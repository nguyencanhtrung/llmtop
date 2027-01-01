import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { loadConfig } from "../src/config.mjs";
import { withLock } from "../src/lock.mjs";
import { machineCommand, machineStatus, syncMachines } from "../src/machines.mjs";
import { mirrorArchiveRoot } from "../src/mirror-path.mjs";
import { serve } from "../src/serve.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "llmtop.mjs");
// The real rsync runs in these tests, over the fake ssh below; without it they are skipped.
const rsync = spawnSync("sh", ["-c", "command -v rsync"], { encoding: "utf8" }).stdout.trim();
const needsRsync = { skip: rsync ? false : "rsync is not installed" };
// The PATH of a session on the "server": the system folders and where rsync lives, nothing of the client's.
const REMOTE_PATH = [...new Set([...(rsync ? [dirname(rsync)] : []), "/usr/bin", "/bin"])].join(":");

// Stands in for ssh, first on PATH. Like ssh it hands the words after the host, joined by spaces, to a shell; here
// that shell runs on this machine, in home/<host>, so rsync speaks its real protocol with a real rsync "server".
// Like sshd it starts that shell in the server's own environment: nothing of the client's reaches the command but its
// words. The file env in the remote home stands for what the server's login sets; without it the login shell runs nothing,
// and no llmtop found there reaches a registry.
// Every invocation is recorded in log (one argument per line, then ---). A host with a file in down/ refuses the
// connection; one with a file in hung/ accepts it and never answers.
const FAKE_SSH = `#!/bin/sh
{ printf '%s\\n' "$@"; echo ---; } >> "$FAKE_SSH/log"
asked="$*"
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
host=$1; shift
if [ -e "$FAKE_SSH/down/$host" ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi
if [ -e "$FAKE_SSH/newkey-$host" ]; then case "$asked" in *BatchMode*) echo "Host key verification failed." >&2; exit 255 ;; *) rm "$FAKE_SSH/newkey-$host" ;; esac; fi
if [ -e "$FAKE_SSH/locked-$host" ]; then echo "$host: Permission denied (publickey,password)." >&2; exit 255; fi
if [ -e "$FAKE_SSH/hung/$host" ]; then exec sleep 60; fi
cd "$FAKE_SSH/home/$host" || exit 255
exec env -i HOME="$PWD" PATH="${REMOTE_PATH}" SHELL=/bin/false LLMTOP_REGISTRY=http://127.0.0.1:1 /bin/sh -c 'if [ -f env ]; then . ./env; fi
'"$*"
`;

// Stands in for llmtop on a server: records its environment and arguments in calls.log of the remote home.
// scan appends the file "pending" to an archived transcript, as a scan archives lines written since the last one,
// or fails like a scan that stops on an error when the file "scan-fails" exists; with the file "slow" it takes two seconds.
const FAKE_LLMTOP = `#!/bin/sh
echo "NO_SYNC=\${LLMTOP_NO_SYNC:-unset} $*" >> calls.log
if [ "$1" = "--version" ]; then echo 9.8.7; exit 0; fi
if [ -e slow ]; then sleep 2; fi
if [ -e scan-fails ]; then echo "error: disk full" >&2; exit 1; fi
if [ -e pending ]; then cat pending >> .config/llmtop/data/archive/claude/demo/s1.jsonl; rm pending; fi
exit 0
`;

const ARCHIVE = join(".config", "llmtop", "data", "archive");

// A temp folder holding this machine (config, data) and one remote home per host, each with the fake llmtop.
function world(hosts, extra = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "llmtop-machines-")));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "down"));
  mkdirSync(join(dir, "hung"));
  writeFileSync(join(dir, "bin", "ssh"), FAKE_SSH);
  chmodSync(join(dir, "bin", "ssh"), 0o755);
  for (const host of hosts) {
    mkdirSync(join(dir, "home", host, ARCHIVE, "claude", "demo"), { recursive: true });
    writeFileSync(join(dir, "home", host, "llmtop"), FAKE_LLMTOP);
    chmodSync(join(dir, "home", host, "llmtop"), 0o755);
  }
  const file = join(dir, "config.json");
  const machines = Object.fromEntries(hosts.map((h) => [h, { host: h, command: "./llmtop" }]));
  writeFileSync(file, JSON.stringify({ providers: { claude: { transcripts: join(dir, "none") } }, data: "data", machines, ...extra }));
  const lines = (path) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
  return {
    dir, file,
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_SSH: dir, LLMTOP_CONFIG: file, LLMTOP_NO_SYNC: "", LLMTOP_REGISTRY: "http://127.0.0.1:1" },
    config: () => loadConfig(file),
    home: (host) => join(dir, "home", host),
    remote: (host, ...path) => join(dir, "home", host, ARCHIVE, ...path),
    mirror: (host, ...path) => join(mirrorArchiveRoot(join(dir, "data", "remotes", host)), ...path),
    status: (host) => JSON.parse(readFileSync(join(dir, "data", "remotes", host, "status.json"), "utf8")),
    down: (host) => writeFileSync(join(dir, "down", host), ""),
    hang: (host) => writeFileSync(join(dir, "hung", host), ""),
    calls: (host) => lines(join(dir, "home", host, "calls.log")),
    ssh: () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").split("---\n").filter(Boolean).map((c) => c.split("\n").slice(0, -1)) : []),
    run: (args, env = {}) => {
      const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_SSH: dir, LLMTOP_CONFIG: file, LLMTOP_NO_SYNC: "", LLMTOP_REGISTRY: "http://127.0.0.1:1", ...env } });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

// Every file under a folder: relative path -> its bytes in hex.
function tree(root, dir = root, out = {}) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) tree(root, join(dir, e.name), out);
    else out[relative(root, join(dir, e.name))] = readFileSync(join(dir, e.name)).toString("hex");
  }
  return out;
}

const hex = (text) => Buffer.from(text).toString("hex");
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const BLOB = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

test("a sync copies the remote archive byte for byte, then only adds: appended lines arrive, a file deleted there stays", needsRsync, async () => {
  const w = world(["alpha"]);
  writeFileSync(w.remote("alpha", "VERSION"), "1\n");
  writeFileSync(w.remote("alpha", "claude", "demo", "s1.jsonl"), '{"n":1}\n{"n":2}\n');
  writeFileSync(w.remote("alpha", "claude", "demo", "blob.bin"), BLOB);
  // Links on the server, to a file of this machine and to nothing: neither they nor what they point at are copied.
  writeFileSync(join(w.dir, "client-file.jsonl"), '{"private":true}\n');
  symlinkSync(join(w.dir, "client-file.jsonl"), w.remote("alpha", "claude", "demo", "link.jsonl"));
  symlinkSync("/nonexistent/target", w.remote("alpha", "claude", "demo", "dangling.jsonl"));
  symlinkSync(w.dir, w.remote("alpha", "claude", "linked-folder"));

  const [first] = await syncMachines(w.config(), { env: w.env });
  assert.deepEqual({ ...first, lastAttempt: "", lastSuccess: "" }, { name: "alpha", host: "alpha", ok: true, error: null, lastAttempt: "", lastSuccess: "" });
  assert.match(first.lastAttempt, ISO);
  assert.match(first.lastSuccess, ISO);
  assert.deepEqual(tree(w.mirror("alpha")), { VERSION: hex("1\n"), "claude/demo/s1.jsonl": hex('{"n":1}\n{"n":2}\n'), "claude/demo/blob.bin": BLOB.toString("hex") });

  // Lines the server archived since, and lines its own scan archives during this sync, both arrive.
  appendFileSync(w.remote("alpha", "claude", "demo", "s1.jsonl"), '{"n":3}\n');
  writeFileSync(join(w.home("alpha"), "pending"), '{"n":4}\n');
  rmSync(w.remote("alpha", "claude", "demo", "blob.bin"));
  await syncMachines(w.config(), { env: w.env });
  assert.deepEqual(tree(w.mirror("alpha")), { VERSION: hex("1\n"), "claude/demo/s1.jsonl": hex('{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}\n'), "claude/demo/blob.bin": BLOB.toString("hex") });
});

test("the remote scan runs with LLMTOP_NO_SYNC=1, every ssh connection is in batch mode, and the command's words reach the server literally", needsRsync, async () => {
  const w = world(["alpha"]);
  await syncMachines(w.config(), { env: w.env });
  // The server's session inherits nothing from this machine, so the variable arrived in the command itself.
  assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan"]);
  for (const args of w.ssh()) {
    assert.ok(args.join(" ").includes("-o BatchMode=yes"), args.join(" "));
    assert.ok(args.join(" ").includes("-o ConnectTimeout=5"), args.join(" "));
  }

  const hostile = world(["alpha"]);
  const raw = JSON.parse(readFileSync(hostile.file, "utf8"));
  raw.machines.alpha.command = "./llmtop $(touch pwned);touch pwned2 'it''s'";
  writeFileSync(hostile.file, JSON.stringify(raw));
  await syncMachines(hostile.config(), { env: hostile.env });
  assert.deepEqual(hostile.calls("alpha"), ["NO_SYNC=1 $(touch pwned);touch pwned2 'it''s' scan"]);
  assert.deepEqual(readdirSync(hostile.home("alpha")).sort(), [".config", "calls.log", "llmtop"]);
});

test("an unreachable machine reports its error, keeps its mirror and last success, and does not hold up the other", needsRsync, async () => {
  const w = world(["alpha", "beta"]);
  for (const h of ["alpha", "beta"]) writeFileSync(w.remote(h, "claude", "demo", "s1.jsonl"), `{"from":"${h}"}\n`);
  const before = await syncMachines(w.config(), { env: w.env });
  assert.deepEqual(before.map((r) => [r.name, r.ok]), [["alpha", true], ["beta", true]]);

  w.down("alpha");
  for (const h of ["alpha", "beta"]) appendFileSync(w.remote(h, "claude", "demo", "s1.jsonl"), '{"later":true}\n');
  const after = await syncMachines(w.config(), { env: w.env });
  const [alpha, beta] = after;
  assert.equal(alpha.ok, false);
  assert.match(alpha.error, /^ssh exited with 255: ssh: connect to host alpha port 22: Connection refused$/);
  assert.equal(alpha.lastSuccess, before[0].lastSuccess);
  assert.ok(alpha.lastAttempt > before[0].lastAttempt);
  assert.deepEqual(tree(w.mirror("alpha")), { "claude/demo/s1.jsonl": hex('{"from":"alpha"}\n') });
  assert.deepEqual(w.status("alpha"), { host: "alpha", lastAttempt: alpha.lastAttempt, lastSuccess: before[0].lastSuccess, error: alpha.error });

  assert.deepEqual([beta.ok, beta.error], [true, null]);
  assert.deepEqual(tree(w.mirror("beta")), { "claude/demo/s1.jsonl": hex('{"from":"beta"}\n{"later":true}\n') });
  assert.deepEqual(w.status("beta"), { host: "beta", lastAttempt: beta.lastAttempt, lastSuccess: beta.lastSuccess, error: null });

  // The status read back from disk, without a connection, is what the sync answered.
  const connections = w.ssh().length;
  assert.deepEqual(machineStatus(w.config()), after);
  assert.equal(w.ssh().length, connections);
});

test("a remote scan that fails still lets rsync copy the archive, and the scan's error is reported", needsRsync, async () => {
  const w = world(["alpha"]);
  writeFileSync(w.remote("alpha", "claude", "demo", "s1.jsonl"), '{"n":1}\n');
  writeFileSync(join(w.home("alpha"), "scan-fails"), "");
  const [r] = await syncMachines(w.config(), { env: w.env });
  assert.equal(r.ok, false);
  assert.match(r.error, /scan on alpha failed \(\.\/llmtop exited with 1: error: disk full\)/);
  assert.match(r.lastSuccess, ISO);
  assert.deepEqual(tree(w.mirror("alpha")), { "claude/demo/s1.jsonl": hex('{"n":1}\n') });
});

test("a rewritten transcript with the same size and mtime updates the mirror and the index", needsRsync, () => {
  const w = world(["alpha"], { timeZone: "UTC" });
  const date = "2026-11-01";
  const timestamp = new Date(`${date}T08:00:00Z`);
  const sessionId = sid(99);
  const parts = ["claude", "demo", `${sessionId}.jsonl.zst`];
  const file = w.remote("alpha", ...parts);
  // The common first frame exceeds the scan's head fingerprint. Only a later
  // frame changes, and its replacement remains the same compressed length.
  const head = zstdCompressSync(`${JSON.stringify(user(timestamp.toISOString(), "message ".repeat(600), { sessionId }))}\n`);
  const response = assistant(timestamp.toISOString(), "same-request", {}, { rec: { sessionId } });
  const archive = (output) => {
    response.message.usage.output_tokens = output;
    return Buffer.concat([head, zstdCompressSync(`${JSON.stringify(response)}\n`)]);
  };
  const initial = archive(100);
  let changedOutput = 101, changed = archive(changedOutput);
  while (changed.length !== initial.length && changedOutput < 199) changed = archive(++changedOutput);
  assert.equal(changed.length, initial.length);
  assert.notDeepEqual(changed, initial);
  const write = (bytes) => {
    writeFileSync(file, bytes);
    utimesSync(file, timestamp, timestamp);
  };
  const scan = () => {
    const result = w.run(["scan"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /machine alpha \(alpha\): synced/);
  };
  const output = () => JSON.parse(w.run(["usage", "--since", date, "--until", date, "--json"]).stdout).total.o;
  write(initial);
  scan();
  assert.equal(output(), 100);
  write(changed);
  scan();
  assert.deepEqual(readFileSync(w.mirror("alpha", ...parts)), changed);
  assert.equal(output(), changedOutput);
});

test("an interrupted or invalid staged transfer preserves the mirror until a valid retry", async () => {
  const w = world(["alpha"]);
  const config = w.config();
  const relative = "claude/demo/transcript.jsonl.zst";
  const incoming = join(w.dir, "incoming.zst");
  const valid = (value) => zstdCompressSync(`{"n":${value}}\n`);
  writeFileSync(join(w.dir, "bin", "rsync"), `#!/bin/sh
for dest do :; done
mkdir -p "$dest/claude/demo"
cp "$FAKE_SSH/incoming.zst" "$dest/${relative}"
if [ -e "$FAKE_SSH/interrupted" ]; then exit 23; fi
`, { mode: 0o755 });
  const sync = async () => (await syncMachines(config, { env: w.env }))[0];
  writeFileSync(incoming, valid(1));
  const first = await sync();
  assert.equal(first.ok, true, first.error);
  const old = w.mirror("alpha");

  writeFileSync(incoming, valid(2));
  writeFileSync(join(w.dir, "interrupted"), "");
  const interrupted = await sync();
  assert.match(interrupted.error, /rsync exited with 23/);
  assert.equal(interrupted.lastSuccess, first.lastSuccess);
  assert.equal(w.mirror("alpha"), old);

  rmSync(join(w.dir, "interrupted"));
  writeFileSync(incoming, valid(2).subarray(0, -1));
  const corrupt = await sync();
  assert.equal(corrupt.ok, false, "a successful rsync can still deliver a partial Zstd frame");
  assert.equal(corrupt.lastSuccess, first.lastSuccess);
  assert.equal(w.mirror("alpha"), old);
  assert.deepEqual(readFileSync(w.mirror("alpha", relative)), valid(1));

  writeFileSync(incoming, valid(2));
  const retry = await sync();
  assert.equal(retry.ok, true, retry.error);
  assert.notEqual(w.mirror("alpha"), old);
  assert.deepEqual(readFileSync(w.mirror("alpha", relative)), valid(2));
});

test("migration retains readable legacy files and omits a damaged file removed at the source", needsRsync, async () => {
  const w = world(["alpha"]);
  const legacy = w.mirror("alpha");
  const folder = join("claude", "demo");
  const invalid = "damaged.jsonl.zst";
  const damaged = zstdCompressSync('{"n":1}\n').subarray(0, -1);
  const history = zstdCompressSync('{"n":2}\n');
  const incoming = zstdCompressSync('{"n":3}\n');
  mkdirSync(join(legacy, folder), { recursive: true });
  writeFileSync(join(legacy, folder, invalid), damaged);
  writeFileSync(join(legacy, folder, "history.jsonl.zst"), history);
  writeFileSync(w.remote("alpha", folder, invalid), damaged);
  writeFileSync(w.remote("alpha", folder, "incoming.jsonl.zst"), incoming);

  const sync = async () => (await syncMachines(w.config(), { env: w.env }))[0];
  const failed = await sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /damaged\.jsonl\.zst/);
  assert.equal(w.mirror("alpha"), legacy);

  rmSync(w.remote("alpha", folder, invalid));
  const migrated = await sync();
  assert.equal(migrated.ok, true, migrated.error);
  assert.deepEqual(tree(w.mirror("alpha")), {
    [join(folder, "history.jsonl.zst")]: history.toString("hex"),
    [join(folder, "incoming.jsonl.zst")]: incoming.toString("hex"),
  });
  assert.deepEqual(readFileSync(join(legacy, folder, invalid)), damaged);
});

test("simultaneous pulls serialize without taking the writer lock during transfer", { timeout: 10000 }, async () => {
  const w = world(["alpha"]);
  const config = w.config();
  const active = join(w.dir, "transfer-active");
  const release = join(w.dir, "release-transfer");
  writeFileSync(join(w.dir, "bin", "rsync"), `#!/bin/sh
for dest do :; done
mkdir "$FAKE_SSH/transfer-active" || exit 44
trap 'rmdir "$FAKE_SSH/transfer-active"' EXIT
while [ ! -f "$FAKE_SSH/release-transfer" ]; do sleep 0.05; done
printf '1\\n' > "$dest/VERSION"
`, { mode: 0o755 });
  const pull = () => syncMachines(config, { env: w.env, timeout: 4000 });
  const first = pull();
  let second;
  try {
    const deadline = Date.now() + 2000;
    while (!existsSync(active) && Date.now() < deadline) await sleep(20);
    assert.ok(existsSync(active), "first transfer reached the network phase");
    second = pull();
    // Let the competing pull reach the lock before releasing the first.
    await sleep(150);
    assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan"]);
    await withLock(join(config.data, "write.lock"), () => assert.ok(existsSync(active)), { timeout: 250 });
  } finally {
    writeFileSync(release, "");
    const results = (await Promise.all([first, second])).flat().filter(Boolean);
    for (const row of results) assert.equal(row.ok, true, row.error);
  }
  assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan", "NO_SYNC=1 scan"]);
  assert.equal(readFileSync(w.mirror("alpha", "VERSION"), "utf8"), "1\n");
});

test("a missing remote archive, a missing ssh and a missing rsync are each reported as that machine's error", async (t) => {
  const w = world(["alpha"]);
  const empty = mkdtempSync(join(tmpdir(), "llmtop-nopath-"));

  const [noSsh] = await syncMachines(w.config(), { env: { ...w.env, PATH: empty } });
  assert.deepEqual([noSsh.ok, noSsh.error, noSsh.lastSuccess], [false, "ssh is not installed on this machine", null]);

  // Only the fake ssh on PATH: the remote scan answers, rsync is not found.
  const [noRsync] = await syncMachines(w.config(), { env: { ...w.env, PATH: join(w.dir, "bin") } });
  assert.deepEqual([noRsync.ok, noRsync.error, noRsync.lastSuccess], [false, "rsync is not installed on this machine", null]);
  assert.equal(existsSync(w.mirror("alpha")), false);

  if (needsRsync.skip) return t.diagnostic("rsync is not installed: the missing-archive case is not checked");
  rmSync(join(w.home("alpha"), ".config"), { recursive: true });
  const [gone] = await syncMachines(w.config(), { env: w.env });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /^rsync exited with \d+: /);
  assert.equal(gone.lastSuccess, null);
});

test("a machine that does not answer is stopped after the time limit and reported, without waiting for it", async () => {
  const w = world(["alpha"]);
  w.hang("alpha");
  const started = Date.now();
  const [r] = await syncMachines(w.config(), { env: w.env, timeout: 300 });
  assert.ok(Date.now() - started < 20000, "the sync did not wait for the hung connection");
  assert.deepEqual([r.ok, r.lastSuccess], [false, null]);
  assert.match(r.error, /^ssh did not finish within \d+ minutes and was stopped$/);
  assert.equal(w.status("alpha").error, r.error);
  assert.equal(existsSync(w.mirror("alpha")), false);
});

test("a mirror the scan cannot read (a newer archive format) is that machine's error in llmtop scan and in /api/data", needsRsync, async () => {
  const w = world(["alpha", "beta"]);
  writeFileSync(w.remote("alpha", "VERSION"), "99\n");
  const r = w.run(["scan"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^machine alpha \(alpha\): .*written by a newer llmtop \(format 99.*; no data from it yet$/m);
  assert.doesNotMatch(r.stdout, /alpha.*synced/);
  assert.match(r.stdout, /^machine beta \(beta\): synced$/m);

  // A local-only scan still reports an unreadable legacy mirror. The rejected
  // transfer above did not create one, so simulate a copy left by an old client.
  const legacy = w.mirror("alpha");
  mkdirSync(legacy);
  writeFileSync(join(legacy, "VERSION"), "99\n");
  const local = w.run(["scan"], { LLMTOP_NO_SYNC: "1" });
  assert.match(local.stderr, /^machine alpha \(alpha\): .*written by a newer llmtop/m);
  assert.doesNotMatch(local.stdout + local.stderr, /beta/);

  await withServer(w, w.config(), async ({ post, machines, scans }) => {
    assert.equal((await post("/api/scan")).status, 200);
    const [alpha, beta] = await machines();
    assert.equal(alpha.ok, false);
    assert.match(alpha.error, /written by a newer llmtop \(format 99/);
    assert.equal(alpha.lastSuccess, null);
    assert.deepEqual([beta.ok, beta.error], [true, null]);

    // The server's own report of a refresh carries it too.
    assert.equal((await post("/api/scan?machines=1")).status, 200);
    assert.deepEqual(scans.at(-1).map((m) => [m.name, m.ok]), [["alpha", false], ["beta", true]]);
    assert.match(scans.at(-1)[0].error, /written by a newer llmtop/);
  });
});

test("a mirror the scan cannot read is saved for machine list and GET /api/data, cleared on recovery, and dropped on remove", async () => {
  const w = world(["alpha", "beta"]);
  const scanErrorsFile = join(w.dir, "data", "scan-errors.json");
  // Before the first scan, machine list only reads the disk and works with no errors file.
  const initial = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.deepEqual(initial.map((m) => [m.name, m.ok, m.error]), [["alpha", false, null], ["beta", false, null]]);
  assert.equal(existsSync(scanErrorsFile), false);

  // Give alpha a damaged mirror (newer format) and beta a healthy one; also record a sync error for alpha.
  const alphaMirror = w.mirror("alpha");
  const betaMirror = w.mirror("beta");
  mkdirSync(alphaMirror, { recursive: true });
  mkdirSync(betaMirror, { recursive: true });
  writeFileSync(join(alphaMirror, "VERSION"), "99\n");
  writeFileSync(join(betaMirror, "VERSION"), "1\n");
  writeFileSync(join(w.dir, "data", "remotes", "alpha", "status.json"), JSON.stringify({
    host: "alpha", lastAttempt: "2026-11-02T03:00:00.000Z", lastSuccess: "2026-11-01T03:00:00.000Z", error: "ssh exited with 255: no route",
  }));
  const alphaMirrorBefore = tree(join(w.dir, "data", "remotes", "alpha"));

  const scanned = w.run(["scan"], { LLMTOP_NO_SYNC: "1" });
  assert.equal(scanned.code, 0, scanned.stderr);
  assert.equal((scanned.stderr.match(/written by a newer llmtop/g) ?? []).length, 1, scanned.stderr);
  assert.deepEqual(tree(join(w.dir, "data", "remotes", "alpha")), alphaMirrorBefore);

  // AC 1: machine list shows both the sync error and the scan error for alpha; beta is unaffected.
  const listed = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.equal(listed[0].ok, false);
  assert.match(listed[0].error, /ssh exited with 255: no route/);
  assert.match(listed[0].error, /written by a newer llmtop \(format 99/);
  assert.equal(listed[1].error, null);
  const text = w.run(["machine", "list"], { TZ: "UTC" }).stdout;
  assert.match(text, /^alpha +alpha +2026-11-01 \d\d:00 +ssh exited with 255: no route; .*written by a newer llmtop/m);
  assert.match(text, /^beta +beta +never$/m);

  // AC 3: a newly started server returns the same errors right away, and sees a scan run by another process.
  await withServer(w, w.config(), async ({ machines }) => {
    assert.deepEqual(await machines(), listed);

    // Fix alpha's mirror and clear its sync error, then scan in a separate process.
    writeFileSync(join(alphaMirror, "VERSION"), "1\n");
    writeFileSync(join(w.dir, "data", "remotes", "alpha", "status.json"), JSON.stringify({
      host: "alpha", lastAttempt: "2026-11-02T04:00:00.000Z", lastSuccess: "2026-11-02T04:00:00.000Z", error: null,
    }));
    const recovered = w.run(["scan"], { LLMTOP_NO_SYNC: "1" });
    assert.equal(recovered.code, 0, recovered.stderr);
    const after = await machines();
    assert.deepEqual(after.map((m) => [m.name, m.ok, m.error]), [["alpha", true, null], ["beta", false, null]]);
  });

  // AC 2: after a clean scan, machine list no longer shows the error and no scan-errors.json remains.
  assert.equal(existsSync(scanErrorsFile), false);
  const clean = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.deepEqual(clean.map((m) => [m.name, m.ok, m.error]), [["alpha", true, null], ["beta", false, null]]);

  // AC 4: invalid JSON, wrong shape, and unregistered machine entries are tolerated.
  for (const content of ["{bad json", "{}", JSON.stringify([{ machine: 123, error: "x" }]), JSON.stringify([{ machine: "ghost", error: "boom" }])]) {
    writeFileSync(scanErrorsFile, content);
    const got = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
    assert.deepEqual(got.map((m) => [m.name, m.ok, m.error]), [["alpha", true, null], ["beta", false, null]], content);
  }
  rmSync(scanErrorsFile, { force: true });

  // AC 5: a scan that throws leaves the stored errors file untouched.
  writeFileSync(join(alphaMirror, "VERSION"), "99\n");
  assert.equal(w.run(["scan"], { LLMTOP_NO_SYNC: "1" }).code, 0);
  const savedErrors = readFileSync(scanErrorsFile, "utf8");
  mkdirSync(join(w.dir, "data", "archive"), { recursive: true });
  writeFileSync(join(w.dir, "data", "archive", "VERSION"), "99\n");
  assert.equal(w.run(["scan"], { LLMTOP_NO_SYNC: "1" }).code, 1);
  assert.equal(readFileSync(scanErrorsFile, "utf8"), savedErrors);
  writeFileSync(join(w.dir, "data", "archive", "VERSION"), "1\n");

  // AC 4: removing one machine keeps another's stored error; re-adding under the same name does not show the old error.
  writeFileSync(join(alphaMirror, "VERSION"), "99\n");
  writeFileSync(join(betaMirror, "VERSION"), "99\n");
  assert.equal(w.run(["scan"], { LLMTOP_NO_SYNC: "1" }).code, 0);
  assert.equal(w.run(["machine", "remove", "alpha"]).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(scanErrorsFile, "utf8")).map((e) => e.machine), ["beta"]);
  assert.equal(w.run(["machine", "add", "alpha", "alpha", "--command", "./llmtop"]).code, 0);
  const readded = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.deepEqual(readded.find((m) => m.name === "alpha"), { name: "alpha", host: "alpha", ok: false, error: null, lastAttempt: null, lastSuccess: null });
  assert.match(readded.find((m) => m.name === "beta").error, /written by a newer llmtop \(format 99/);
  assert.equal(w.run(["machine", "remove", "beta"]).code, 0);
  assert.equal(existsSync(scanErrorsFile), false);
});

test("LLMTOP_NO_SYNC=1 skips every machine, and a machine never synced has a status without dates", async () => {
  const w = world(["alpha"]);
  assert.deepEqual(await syncMachines(w.config(), { env: { ...w.env, LLMTOP_NO_SYNC: "1" } }), []);
  assert.deepEqual(w.ssh(), []);
  assert.equal(existsSync(join(w.dir, "data", "remotes")), false);
  assert.deepEqual(machineStatus(w.config()), [{ name: "alpha", host: "alpha", ok: false, error: null, lastAttempt: null, lastSuccess: null }]);
});

test("machine add, list and remove edit the config file, keep its other keys and delete only that machine's folder", () => {
  const w = world(["alpha", "beta"], { port: 5005, extra: { a: [1, 2] } });
  const original = { providers: { claude: { transcripts: join(w.dir, "none") } }, data: "data", port: 5005, extra: { a: [1, 2] } };
  writeFileSync(w.file, JSON.stringify(original));
  const saved = () => JSON.parse(readFileSync(w.file, "utf8"));
  assert.match(w.run(["machine", "list"]).stdout, /^no machines registered/);

  // The check asks the remote llmtop for its version over one ssh connection, without LLMTOP_NO_SYNC.
  const added = w.run(["machine", "add", "alpha", "alpha", "--command", "./llmtop"]);
  assert.equal(added.code, 0, added.stderr);
  assert.doesNotMatch(added.stderr, /^(warning|hint|error):/m);
  assert.match(added.stdout, /registered machine alpha \(alpha\)/);
  assert.match(added.stdout, /llmtop 9\.8\.7/);
  assert.deepEqual(saved(), { ...original, machines: { alpha: { host: "alpha", command: "./llmtop" } } });
  assert.deepEqual(w.calls("alpha"), ["NO_SYNC=unset --version"]);

  // A machine that does not answer stays registered; the command warns, hints and exits non-zero.
  w.down("user@beta");
  const unreachable = w.run(["machine", "add", "beta", "user@beta", "--archive", "/srv/llmtop/archive"]);
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stderr, /warning: beta stays registered.*Connection refused\nhint: ssh could not reach user@beta/);
  assert.deepEqual(saved().machines, { alpha: { host: "alpha", command: "./llmtop" }, beta: { host: "user@beta", archive: "/srv/llmtop/archive" } });

  // llmtop missing from the server's PATH: the hint names --command.
  const noCommand = w.run(["machine", "add", "gamma", "alpha"]);
  assert.equal(noCommand.code, 1);
  assert.match(noCommand.stderr, /hint: .*--command \/full\/path\/to\/llmtop/);
  assert.deepEqual(Object.keys(saved().machines), ["alpha", "beta", "gamma"]);

  for (const [name, host, message] of [["local", "alpha", /"local" names this machine/], ["Bad/Name", "alpha", /the name must be/], ["ok", "-oProxyCommand=evil", /host must be/], ["ok", "a;rm -rf x", /host must be/]]) {
    const r = w.run(["machine", "add", name, host]);
    assert.equal(r.code, 1, `${name} ${host}`);
    assert.match(r.stderr, message);
  }
  assert.equal(w.run(["machine", "add", "onlyname"]).code, 2);

  // A registered name is not given a second host, and neither is the name of a mirror left on disk.
  mkdirSync(join(w.dir, "data", "remotes", "leftover"), { recursive: true });
  for (const name of ["alpha", "leftover"]) {
    const again = w.run(["machine", "add", name, "user@beta"]);
    assert.equal(again.code, 1, name);
    assert.match(again.stderr, new RegExp(`^error: machine ${name} already exists; run \`llmtop machine remove ${name}\` first$`, "m"));
  }
  assert.equal(saved().machines.alpha.host, "alpha");
  assert.equal(w.run(["machine", "remove", "leftover"]).code, 0);
  assert.deepEqual(Object.keys(saved().machines), ["alpha", "beta", "gamma"]);

  const listed = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.deepEqual(listed.map((m) => [m.name, m.host, m.lastSuccess]), [["alpha", "alpha", null], ["beta", "user@beta", null], ["gamma", "alpha", null]]);
  mkdirSync(join(w.dir, "data", "remotes", "beta"), { recursive: true });
  writeFileSync(join(w.dir, "data", "remotes", "beta", "status.json"), JSON.stringify({ host: "user@beta", lastAttempt: "2026-11-02T03:00:00.000Z", lastSuccess: "2026-11-01T03:00:00.000Z", error: "ssh exited with 255: no route" }));
  const text = w.run(["machine", "list"], { TZ: "UTC" }).stdout;
  assert.match(text, /^alpha +alpha +never$/m);
  assert.match(text, /^beta +user@beta +2026-11-01 \d\d:00 +ssh exited with 255: no route$/m);

  // remove deletes <data>/remotes/<name> and nothing beside it.
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(w.dir, "data", "remotes", name, "archive"), { recursive: true });
    writeFileSync(join(w.dir, "data", "remotes", name, "archive", "kept.jsonl"), `${name}\n`);
  }
  writeFileSync(join(w.dir, "data", "usage.db"), "database");
  for (const name of ["..", ".", "../data", "ghost"]) {
    const r = w.run(["machine", "remove", name]);
    assert.equal(r.code, 1, name);
    assert.match(r.stderr, /^error: (not a machine name|no machine named)/, name);
  }
  const removed = w.run(["machine", "remove", "alpha"]);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /removed machine alpha.*llmtop scan/);
  assert.deepEqual(readdirSync(join(w.dir, "data")).sort(), ["pull-locks", "remotes", "usage.db", "write.lock"]);
  assert.deepEqual(tree(join(w.dir, "data", "remotes")), { "beta/archive/kept.jsonl": hex("beta\n"), "beta/status.json": tree(join(w.dir, "data", "remotes", "beta"))["status.json"] });
  assert.equal(readFileSync(join(w.dir, "data", "usage.db"), "utf8"), "database");
  assert.deepEqual(saved(), { ...original, machines: { beta: { host: "user@beta", archive: "/srv/llmtop/archive" }, gamma: { host: "alpha" } } });
  w.run(["machine", "remove", "beta"]);
  w.run(["machine", "remove", "gamma"]);
  assert.deepEqual(saved(), original);
});

test("machine add and remove keep the config file's permission bits", () => {
  const w = world(["alpha"]);
  writeFileSync(w.file, JSON.stringify({ data: "data" }));
  for (const mode of [0o600, 0o664]) {
    chmodSync(w.file, mode);
    assert.equal(w.run(["machine", "add", "alpha", "alpha", "--command", "./llmtop"]).code, 0);
    assert.equal(statSync(w.file).mode & 0o777, mode);
    assert.equal(w.run(["machine", "remove", "alpha"]).code, 0);
    assert.equal(statSync(w.file).mode & 0o777, mode);
  }
});

test("an invalid machines entry stops scan with its error, while machine list shows it and machine remove deletes it", () => {
  const w = world(["alpha"]);
  const raw = JSON.parse(readFileSync(w.file, "utf8"));
  raw.machines = { ...raw.machines, broken: { host: "a@-F" }, "Bad/Name": { host: "alpha" } };
  writeFileSync(w.file, JSON.stringify(raw));
  writeFileSync(join(w.dir, "data-sibling"), "kept");

  const scanned = w.run(["scan"]);
  assert.equal(scanned.code, 1);
  assert.match(scanned.stderr, /^error: machine "broken" in .*: host must be/);
  assert.deepEqual(w.ssh(), []);

  const listed = JSON.parse(w.run(["machine", "list", "--json"]).stdout);
  assert.deepEqual(listed.map((m) => [m.name, m.host, m.ok]), [["alpha", "alpha", false], ["broken", "a@-F", false], ["Bad/Name", "alpha", false]]);
  assert.equal(listed[0].error, null);
  assert.match(listed[1].error, /host must be/);
  assert.match(listed[2].error, /the name must be/);

  for (const name of ["broken", "Bad/Name"]) assert.equal(w.run(["machine", "remove", name]).code, 0, name);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(w.file, "utf8")).machines), ["alpha"]);
  assert.equal(readFileSync(join(w.dir, "data-sibling"), "utf8"), "kept");
  assert.equal(w.run(["scan"], { LLMTOP_NO_SYNC: "1" }).code, 0);
});

test("machine add creates a missing config file and its folder", () => {
  const w = world(["alpha"]);
  const file = join(w.dir, "fresh", "llmtop", "config.json");
  const r = w.run(["machine", "add", "alpha", "alpha", "--command", "./llmtop"], { LLMTOP_CONFIG: file });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { machines: { alpha: { host: "alpha", command: "./llmtop" } } });
});

// A second llmtop home is the server: its real scan runs through the fake ssh, and rsync mirrors what it archived.
function twoMachines() {
  const w = world([]);
  const server = makeHome();
  writeTranscript(server.transcripts, "demo", sid(71), [user("2026-11-01T01:00:00Z", "written on the server: marker-7f3a"), assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 100 })]);
  mkdirSync(w.home("box"), { recursive: true });
  writeFileSync(join(w.home("box"), "env"), `export LLMTOP_CONFIG='${server.config}'\n`);
  const local = makeHome({ machines: { box: { host: "box", command: `${process.execPath} ${BIN}`, archive: join(server.data, "archive") } } });
  writeTranscript(local.transcripts, "demo", sid(72), [user("2026-11-01T02:00:00Z", "written here"), assistant("2026-11-01T02:00:05Z", "m2", { output_tokens: 50 })]);
  return { w, server, local, mirror: () => mirrorArchiveRoot(join(local.data, "remotes", "box")) };
}

test("llmtop scan syncs the machines first, reports each on its own line, and stays local under LLMTOP_NO_SYNC=1", needsRsync, () => {
  const { w, server, local, mirror } = twoMachines();
  assert.equal(existsSync(server.data), false);

  const quiet = w.run(["scan"], { LLMTOP_CONFIG: local.config, LLMTOP_NO_SYNC: "1" });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /box/);
  assert.deepEqual(w.ssh(), []);
  assert.equal(existsSync(join(local.data, "remotes")), false);

  const r = w.run(["scan"], { LLMTOP_CONFIG: local.config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^machine box \(box\): synced$/m);
  // The server's own scan archived its transcript, and the mirror holds exactly that archive.
  const archived = tree(join(server.data, "archive"));
  const transcript = Object.keys(archived).find((path) => path.endsWith(".jsonl.zst"));
  assert.ok(zstdDecompressSync(Buffer.from(archived[transcript], "hex")).includes("marker-7f3a"), "the server archived its transcript");
  assert.deepEqual(tree(mirror()), archived);

  // An unreachable machine is an error line, with the age of its data; the local scan still succeeds.
  w.down("box");
  const stale = w.run(["scan"], { LLMTOP_CONFIG: local.config });
  assert.equal(stale.code, 0, stale.stderr);
  assert.match(stale.stderr, /^machine box \(box\): ssh exited with 255: .*Connection refused; showing data from \d{4}-\d\d-\d\d \d\d:\d\d$/m);
  assert.deepEqual(tree(mirror()), archived);
});

test("a machine serves its own archive while pulling another machine, and only direct registrations contribute usage", needsRsync, () => {
  const w = world(["b", "c"]);
  const date = "2026-11-01";
  const timestamp = `${date}T01:00:00Z`;
  const remote = (host, home) => ({ host, command: `${process.execPath} ${BIN}`, archive: join(home.data, "archive") });
  const c = makeHome();
  const b = makeHome({ machines: { c: remote("c", c) } });
  const a = makeHome({ machines: { b: remote("b", b) } });
  writeTranscript(b.transcripts, "demo", sid(73), [user(timestamp, "written on B"), assistant(timestamp, "b-first", { output_tokens: 30 })]);
  writeTranscript(c.transcripts, "demo", sid(74), [user(timestamp, "written on C"), assistant(timestamp, "c-first", { output_tokens: 40 })]);
  for (const [name, home] of [["b", b], ["c", c]]) {
    writeFileSync(join(w.home(name), "env"), `export LLMTOP_CONFIG='${home.config}' FAKE_SSH='${w.dir}'\nexport PATH='${join(w.dir, "bin")}':"$PATH"\n`);
  }
  const run = (home, args) => {
    const result = w.run(args, { LLMTOP_CONFIG: home.config });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  const output = (home) => JSON.parse(run(home, ["usage", "--since", date, "--until", date, "--json"])).total.o;
  const sshLog = join(w.dir, "log");
  const connectedHosts = () => readFileSync(sshLog, "utf8").split("\n").filter((arg) => arg === "b" || arg === "c");
  const localArchive = (home) => tree(join(home.data, "archive"));
  const mirror = (home, name) => tree(mirrorArchiveRoot(join(home.data, "remotes", name)));

  run(b, ["scan"]);
  assert.equal(output(b), 70);
  assert.deepEqual(connectedHosts(), ["c", "c"]);
  assert.deepEqual(mirror(b, "c"), localArchive(c));
  rmSync(sshLog);

  run(a, ["scan"]);
  assert.equal(output(a), 30);
  assert.deepEqual(connectedHosts(), ["b", "b"]);
  assert.deepEqual(mirror(a, "b"), localArchive(b));
  rmSync(sshLog);

  const config = JSON.parse(readFileSync(a.config, "utf8"));
  config.machines.c = remote("c", c);
  writeFileSync(a.config, JSON.stringify(config));
  run(a, ["scan"]);
  assert.equal(output(a), 70);
  assert.deepEqual(connectedHosts().sort(), ["b", "b", "c", "c"]);
  assert.deepEqual(mirror(a, "c"), localArchive(c));
  assert.equal(output(b), 70);
  assert.equal(output(c), 40);
});

// What the page sends with every POST; the server refuses one without it.
const PAGE = { "x-llmtop": "1" };

// Runs fn against a server for this config whose ssh is the fake one (the server starts ssh with its own environment).
// scans collects the machines each scan reported.
async function withServer(w, config, fn) {
  const saved = { PATH: process.env.PATH, FAKE_SSH: process.env.FAKE_SSH, LLMTOP_NO_SYNC: process.env.LLMTOP_NO_SYNC };
  Object.assign(process.env, { PATH: w.env.PATH, FAKE_SSH: w.dir, LLMTOP_NO_SYNC: "" });
  const scans = [];
  const server = await serve(config, { port: 0, onScan: (t, machines) => scans.push(machines) });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const send = (method, path, headers) => new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (c) => { body += c; }).on("end", () => done({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
    });
    req.on("error", fail).end();
  });
  try {
    await fn({
      url, port, scans, send,
      post: (path) => send("POST", path, PAGE),
      get: (path) => send("GET", path).then((r) => r.body),
      machines: () => send("GET", "/api/data").then((r) => r.body.machines),
    });
  } finally {
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test("POST /api/scan stays on this machine unless asked for the machines, and /api/data lists their status", needsRsync, async () => {
  const { w, local, server: remote } = twoMachines();
  await withServer(w, loadConfig(local.config), async ({ post, machines, scans }) => {
    assert.deepEqual((await post("/api/scan")).body.errors, []);
    assert.deepEqual(w.ssh(), []);
    assert.deepEqual(await machines(), [{ name: "box", host: "box", ok: false, error: null, lastAttempt: null, lastSuccess: null }]);

    assert.deepEqual((await post("/api/scan?machines=1")).body.errors, []);
    assert.ok(existsSync(join(remote.data, "archive")), "the server scanned");
    const [box, ...rest] = await machines();
    assert.deepEqual(rest, []);
    assert.deepEqual({ ...box, lastAttempt: "", lastSuccess: "" }, { name: "box", host: "box", ok: true, error: null, lastAttempt: "", lastSuccess: "" });
    assert.match(box.lastSuccess, ISO);
    assert.deepEqual(scans.map((s) => s.map((m) => [m.name, m.ok])), [[], [["box", true]]]);

    // Reading the rows opens no connection.
    const connections = w.ssh().length;
    await machines();
    assert.equal(w.ssh().length, connections);
  });
});

test("a machine added to config.json while serve is running is listed in /api/data and synced on POST /api/scan?machines=1", needsRsync, async () => {
  const { w, local, server: remote } = twoMachines();
  const rawBefore = JSON.parse(readFileSync(local.config, "utf8"));
  const boxEntry = rawBefore.machines.box;
  writeFileSync(local.config, JSON.stringify({ ...rawBefore, machines: {} }));

  await withServer(w, loadConfig(local.config), async ({ post, machines }) => {
    assert.equal((await post("/api/scan")).status, 200);
    assert.deepEqual(await machines(), []);

    writeFileSync(local.config, JSON.stringify({ ...rawBefore, machines: { box: boxEntry } }));
    assert.deepEqual(await machines(), [{ name: "box", host: "box", ok: false, error: null, lastAttempt: null, lastSuccess: null }]);

    assert.equal((await post("/api/scan?machines=1")).status, 200);
    assert.ok(existsSync(join(remote.data, "archive")), "the newly added server scanned");
    const [box, ...rest] = await machines();
    assert.deepEqual(rest, []);
    assert.equal(box.name, "box");
    assert.equal(box.ok, true);
    assert.match(box.lastSuccess, ISO);
  });
});

test("a POST another web site could send is refused: no scan runs and no ssh starts", needsRsync, async () => {
  const w = world(["alpha"]);
  await withServer(w, w.config(), async ({ port, send, scans }) => {
    const own = `http://127.0.0.1:${port}`;
    for (const [what, headers] of [
      ["no page header", {}],
      ["a form post from another site", { origin: "https://evil.example", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "content-type": "text/plain" }],
      ["the header, from another origin", { ...PAGE, origin: "https://evil.example" }],
      ["the header, from another port of this machine", { ...PAGE, origin: `http://127.0.0.1:${port + 1}` }],
      ["the header, from an opaque origin", { ...PAGE, origin: "null" }],
      ["a domain rebound to this machine, same-origin to the browser", { ...PAGE, host: `evil.example:${port}`, origin: `http://evil.example:${port}`, "sec-fetch-site": "same-origin" }],
      ["the header, cross-site by the browser's account", { ...PAGE, "sec-fetch-site": "cross-site" }],
      ["the header, same-site only", { ...PAGE, "sec-fetch-site": "same-site" }],
    ]) {
      for (const path of ["/api/scan?machines=1", "/api/scan"]) {
        const r = await send("POST", path, { host: `127.0.0.1:${port}`, ...headers });
        assert.equal(r.status, 403, `${what}: ${path}`);
        assert.equal(typeof r.body.error, "string", what);
      }
    }
    // The preflight a browser sends before a cross-site request with the header gets no permission.
    const preflight = await send("OPTIONS", "/api/scan?machines=1", { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-llmtop" });
    assert.ok(preflight.status >= 400, `OPTIONS answered ${preflight.status}`);
    assert.deepEqual(Object.keys(preflight.headers).filter((h) => h.startsWith("access-control-")), []);
    assert.deepEqual(scans, []);
    assert.deepEqual(w.ssh(), []);
    assert.deepEqual(w.calls("alpha"), []);

    // The page's own POST, as a browser sends it, is answered.
    const mine = await send("POST", "/api/scan?machines=1", { ...PAGE, origin: own, "sec-fetch-site": "same-origin" });
    assert.equal(mine.status, 200);
    assert.deepEqual(scans.map((s) => s.map((m) => [m.name, m.ok])), [[["alpha", true]]]);
    assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan"]);
  });
});

test("while a slow machine syncs, the rows are still served, the progress says so, and a second refresh shares the sync", needsRsync, async () => {
  const w = world(["alpha"]);
  writeFileSync(join(w.home("alpha"), "slow"), "");
  await withServer(w, w.config(), async ({ post, get, scans }) => {
    assert.equal((await post("/api/scan")).status, 200);
    let over = false;
    const refreshes = [post("/api/scan?machines=1"), post("/api/scan?machines=1")].map((p) => p.then((r) => { over = true; return r; }));
    let progress = null;
    while (!progress && !over) progress = await get("/api/scan/progress");
    assert.deepEqual(progress, { reason: "update", step: "sync", done: 0, total: 1, bytes: 0, totalBytes: 0 });
    assert.ok(Array.isArray((await get("/api/data")).facts));
    assert.equal(over, false, "the rows were answered while the machine was still syncing");

    assert.deepEqual((await Promise.all(refreshes)).map((r) => r.status), [200, 200]);
    assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan"]);
    assert.deepEqual(scans.slice(1).map((s) => s.map((m) => [m.name, m.ok])), [[["alpha", true]], [["alpha", true]]]);
    assert.equal(await get("/api/scan/progress"), null);
  });
});

test("machine add authorizes the key, installs a missing llmtop and stores its full path; --command installs nothing", async () => {
  const w = world(["alpha"], { machines: {} });
  const home = w.home("alpha");
  const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };
  // The login shell alone has node and npm on its PATH, as with a version manager loaded by an rc file.
  mkdirSync(join(home, "tools"));
  // A node that names itself as its executable: the real one's folder may hold the real npm and llmtop.
  const NODE = `#!/bin/sh\n[ "$*" = "-p process.execPath" ] && { echo "$0"; exit 0; }\nexec "${process.execPath}" "$@"\n`;
  exe(join(home, "tools", "node"), NODE);
  exe(join(home, "loginsh"), '#!/bin/sh\n[ "$1" = -lc ] || exit 9\nprintf "rc noise"\nPATH=$HOME/tools:/usr/bin:/bin exec sh -c "$2"\n');
  writeFileSync(join(home, "env"), "export SHELL=$HOME/loginsh\n");
  // The global folder does not exist here, so the install goes to ~/.local.
  exe(join(home, "tools", "npm"), `#!/bin/sh
echo "$*" >> "$HOME/npm.log"
if [ "$1" = prefix ]; then echo /nonexistent; exit 0; fi
mkdir -p "$4/lib/node_modules/llmtop/bin"
cat "$HOME/llmtop.mjs" > "$4/lib/node_modules/llmtop/bin/llmtop.mjs"
chmod +x "$4/lib/node_modules/llmtop/bin/llmtop.mjs"
`);
  // `update` moves it to 9.9.9, and records the npm prefix it was given.
  writeFileSync(join(home, "version"), "9.9.9");
  writeFileSync(join(home, "llmtop.mjs"), `import { readFileSync, writeFileSync } from "node:fs";
const v = process.env.HOME + "/version";
if (process.argv[2] === "update") { writeFileSync(v, "9.9.9"); writeFileSync(process.env.HOME + "/updated", process.env.npm_config_prefix ?? ""); }
else console.log(readFileSync(v, "utf8"));
`);
  const registry = createServer((_, res) => res.end('{"version":"9.9.9"}'));
  await new Promise((done) => registry.listen(0, "127.0.0.1", done));
  registry.unref();
  w.env.LLMTOP_REGISTRY = `http://127.0.0.1:${registry.address().port}`;
  writeFileSync(join(w.dir, "newkey-alpha"), "");
  writeFileSync(join(w.dir, "locked-alpha"), "");
  exe(join(w.dir, "bin", "ssh-copy-id"), '#!/bin/sh\necho "$@" > "$FAKE_SSH/copied"\nrm "$FAKE_SSH/locked-$1"\n');
  const add = async (name, options, interactive) => {
    let stdout = "", stderr = "";
    const code = await machineCommand({ config: w.config(), positional: ["add", name, "alpha"], options, env: w.env, interactive, out: { write: (s) => { stdout += s; } }, err: { write: (s) => { stderr += s; } } });
    return { code, stdout, stderr };
  };
  // Without a terminal no key is accepted and nothing is authorized or installed.
  const unattended = await add("a1", {}, false);
  assert.equal(unattended.code, 1);
  assert.match(unattended.stderr, /Host key verification failed\.\nhint: .*`ssh alpha`/);
  assert.equal(existsSync(join(w.dir, "copied")), false);

  const given = await add("a2", { command: "./absent" }, true);
  assert.equal(given.code, 1);
  assert.equal(readFileSync(join(w.dir, "copied"), "utf8"), "alpha\n");
  assert.equal(existsSync(join(home, "npm.log")), false);

  const added = await add("a3", {}, false);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /installed llmtop on alpha\nalpha answers with llmtop 9\.9\.9/);
  assert.match(readFileSync(join(home, "npm.log"), "utf8"), /^prefix -g\ninstall -g --prefix \S+\/\.local llmtop@latest\n$/);
  assert.equal(w.config().machines.a3.command, `${home}/tools/node ${home}/.local/lib/node_modules/llmtop/bin/llmtop.mjs`);

  assert.match(added.stderr, /note: this machine has llmtop \S+, older than 9\.9\.9; run `llmtop update` here/);
  assert.equal(existsSync(join(home, "updated")), false);

  // Already installed, only off the non-interactive PATH: found, not installed again.
  symlinkSync(join(home, ".local/lib/node_modules/llmtop/bin/llmtop.mjs"), join(home, "tools", "llmtop"));
  rmSync(join(home, "npm.log"));
  writeFileSync(join(home, "version"), "0.1.0");
  const again = await add("a4", {}, false);
  assert.match(again.stdout, /found llmtop on alpha/);
  assert.match(again.stdout, /updating llmtop 0\.1\.0 on alpha to 9\.9\.9…\nalpha answers with llmtop 9\.9\.9/);
  assert.equal(readFileSync(join(home, "updated"), "utf8"), join(home, ".local"));
  assert.equal(existsSync(join(home, "npm.log")), false);

  // An old llmtop under --command is the user's to update: only a note.
  writeFileSync(join(home, "version"), "0.1.0");
  const old = await add("a6", { command: w.config().machines.a4.command }, false);
  assert.equal(old.code, 0);
  assert.match(old.stderr, /note: alpha has llmtop 0\.1\.0, older than 9\.9\.9; run `llmtop update` there/);
  assert.equal(readFileSync(join(home, "version"), "utf8"), "0.1.0");

  // A too old default Node gives way to a suitable one of nvm.
  mkdirSync(join(home, ".nvm/versions/node/v24/bin"), { recursive: true });
  exe(join(home, ".nvm/versions/node/v24/bin/node"), NODE);
  rmSync(join(home, "tools", "node"));
  exe(join(home, "tools", "node"), "#!/bin/sh\nexit 1\n");
  const nvm = await add("a7", {}, false);
  assert.equal(nvm.code, 0, nvm.stderr);
  rmSync(join(home, ".nvm"), { recursive: true });
  assert.match((await add("a8", {}, false)).stderr, /alpha has a Node\.js that is too old/);

  // An llmtop that Node cannot run as a file (a shell shim) is reported, not doubled by an install.
  exe(join(home, "tools", "node"), NODE);
  rmSync(join(home, "tools", "llmtop"));
  mkdirSync(join(home, ".local/share/pnpm"), { recursive: true });
  exe(join(home, ".local/share/pnpm", "llmtop"), "#!/bin/sh\necho 1.0.0\n");
  rmSync(join(home, "npm.log"), { force: true });
  assert.match((await add("b1", {}, false)).stderr, /only runs with its login PATH/);
  assert.equal(existsSync(join(home, "npm.log")), false);

  // What the server answers is never run as an ssh option, stored or printed unless it is two plain paths.
  const login = readFileSync(join(home, "loginsh"), "utf8");
  for (const [i, answer] of ["found -oProxyCommand /path/evil", "found", "found /a/node /b /c", "found /a/node /b;id", "\x1b[31mx /a /b"].entries()) {
    exe(join(home, "loginsh"), `#!/bin/sh\necho "llmtop-setup ${answer}"\n`);
    const hostile = await add(`c${i}`, {}, false);
    assert.equal(hostile.code, 1);
    assert.equal(w.config().machines[`c${i}`].command, "llmtop");
    assert.ok(!hostile.stdout.includes("\x1b"));
  }
  assert.ok(!w.ssh().flat().some((arg) => arg.includes("ProxyCommand")));
  exe(join(home, "loginsh"), login);

  // An update that breaks llmtop there is a failure, and a version with more text after it is read.
  exe(join(home, "wrapped"), "#!/bin/sh\necho '0.1.0 (dev build)'\n");
  assert.equal((await add("d1", { command: "./wrapped" }, false)).code, 0);
  rmSync(join(home, ".local/share/pnpm"), { recursive: true });
  writeFileSync(join(home, "version"), "0.1.0");
  writeFileSync(join(home, "llmtop.mjs"), `import { readFileSync, writeFileSync } from "node:fs";
const v = process.env.HOME + "/version";
if (process.argv[2] === "update") writeFileSync(v, "broken");
else console.log(readFileSync(v, "utf8"));
`);
  const broken = await add("d2", {}, false);
  assert.equal(broken.code, 1);
  assert.doesNotMatch(broken.stdout, /answers with/);

  // No Node on the server: registered, with the reason.
  rmSync(join(home, "tools"), { recursive: true });
  writeFileSync(join(home, "loginsh"), '#!/bin/sh\nPATH=/nonexistent exec /bin/sh -c "PATH=/nonexistent; $(printf %s "$2" | /usr/bin/sed "s/^exec sh/exec \\/bin\\/sh/")"\n');
  const bare = await add("a5", {}, false);
  assert.equal(bare.code, 1);
  registry.close();
  assert.match(bare.stderr, /alpha has no Node\.js; install Node\.js/);
  rmSync(w.dir, { recursive: true });
});
