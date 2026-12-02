import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { loadConfig } from "../src/config.mjs";
import { machineStatus, syncMachines } from "../src/machines.mjs";
import { serve } from "../src/serve.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "llmtop.mjs");
// The real rsync runs in these tests, over the fake ssh below; without it they are skipped.
const needsRsync = { skip: spawnSync("rsync", ["--version"]).status === 0 ? false : "rsync is not installed" };

// Stands in for ssh, first on PATH. Like ssh it hands the words after the host, joined by spaces, to a shell; here
// that shell runs on this machine, in home/<host>, so rsync speaks its real protocol with a real rsync "server".
// Every invocation is recorded in log (one argument per line, then ---). A host with a file in down/ refuses the connection.
const FAKE_SSH = `#!/bin/sh
{ printf '%s\\n' "$@"; echo ---; } >> "$FAKE_SSH/log"
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
host=$1; shift
if [ -e "$FAKE_SSH/down/$host" ]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255; fi
cd "$FAKE_SSH/home/$host" || exit 255
if [ -f env ]; then . ./env; fi
exec /bin/sh -c "$*"
`;

// Stands in for llmtop on a server: records its environment and arguments in calls.log of the remote home.
// scan appends the file "pending" to an archived transcript, as a scan archives lines written since the last one,
// or fails like a scan that stops on an error when the file "scan-fails" exists.
const FAKE_LLMTOP = `#!/bin/sh
echo "NO_SYNC=\${LLMTOP_NO_SYNC:-unset} $*" >> calls.log
if [ "$1" = "--version" ]; then echo 9.8.7; exit 0; fi
if [ -e scan-fails ]; then echo "error: disk full" >&2; exit 1; fi
if [ -e pending ]; then cat pending >> .config/llmtop/data/archive/claude/demo/s1.jsonl; rm pending; fi
exit 0
`;

const ARCHIVE = join(".config", "llmtop", "data", "archive");

// A temp folder holding this machine (config, data) and one remote home per host, each with the fake llmtop.
function world(hosts, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-machines-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "down"));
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
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_SSH: dir, LLMTOP_CONFIG: file, LLMTOP_NO_SYNC: "" },
    config: () => loadConfig(file),
    home: (host) => join(dir, "home", host),
    remote: (host, ...path) => join(dir, "home", host, ARCHIVE, ...path),
    mirror: (host, ...path) => join(dir, "data", "remotes", host, "archive", ...path),
    status: (host) => JSON.parse(readFileSync(join(dir, "data", "remotes", host, "status.json"), "utf8")),
    down: (host) => writeFileSync(join(dir, "down", host), ""),
    calls: (host) => lines(join(dir, "home", host, "calls.log")),
    ssh: () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").split("---\n").filter(Boolean).map((c) => c.split("\n").slice(0, -1)) : []),
    run: (args, env = {}) => {
      const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_SSH: dir, LLMTOP_CONFIG: file, LLMTOP_NO_SYNC: "", ...env } });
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
  assert.deepEqual(w.calls("alpha"), ["NO_SYNC=1 scan"]);
  const calls = w.ssh();
  assert.deepEqual(calls[0].slice(-2), ["alpha", "LLMTOP_NO_SYNC=1 ./llmtop scan"]);
  assert.equal(calls.length, 2, "one connection for the scan, one for rsync");
  for (const args of calls) {
    assert.ok(args.join(" ").includes("-o BatchMode=yes"), args.join(" "));
    assert.ok(args.join(" ").includes("-o ConnectTimeout=10"), args.join(" "));
  }
  // rsync is asked to copy, never to delete or write in place.
  assert.doesNotMatch(calls[1].join(" "), /--delete|--append|--inplace/);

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

test("a machine whose archive is in a newer format than this llmtop reads is reported as failed, with the data age kept", needsRsync, async () => {
  const w = world(["alpha"]);
  writeFileSync(w.remote("alpha", "VERSION"), "99\n");
  const [synced] = await syncMachines(w.config(), { env: w.env });
  assert.equal(synced.ok, false);
  assert.match(synced.error, /written by a newer llmtop \(format 99/);
  assert.ok(synced.lastSuccess);
  assert.deepEqual(machineStatus(w.config()), [synced]);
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
  assert.deepEqual([added.code, added.stderr], [0, ""]);
  assert.match(added.stdout, /registered machine alpha \(alpha\)/);
  assert.match(added.stdout, /llmtop 9\.8\.7/);
  assert.deepEqual(saved(), { ...original, machines: { alpha: { host: "alpha", command: "./llmtop" } } });
  assert.deepEqual(w.calls("alpha"), ["NO_SYNC=unset --version"]);
  assert.deepEqual(w.ssh().map((c) => c.slice(-2)), [["alpha", "./llmtop --version"]]);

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
  assert.deepEqual(readdirSync(join(w.dir, "data")).sort(), ["remotes", "usage.db"]);
  assert.deepEqual(tree(join(w.dir, "data", "remotes")), { "beta/archive/kept.jsonl": hex("beta\n"), "beta/status.json": tree(join(w.dir, "data", "remotes", "beta"))["status.json"] });
  assert.equal(readFileSync(join(w.dir, "data", "usage.db"), "utf8"), "database");
  assert.deepEqual(saved(), { ...original, machines: { beta: { host: "user@beta", archive: "/srv/llmtop/archive" }, gamma: { host: "alpha" } } });
  w.run(["machine", "remove", "beta"]);
  w.run(["machine", "remove", "gamma"]);
  assert.deepEqual(saved(), original);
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
  return { w, server, local, mirror: join(local.data, "remotes", "box", "archive") };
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
  assert.deepEqual(tree(mirror), archived);

  // An unreachable machine is an error line, with the age of its data; the local scan still succeeds.
  w.down("box");
  const stale = w.run(["scan"], { LLMTOP_CONFIG: local.config });
  assert.equal(stale.code, 0, stale.stderr);
  assert.match(stale.stderr, /^machine box \(box\): ssh exited with 255: .*Connection refused; showing data from \d{4}-\d\d-\d\d \d\d:\d\d$/m);
  assert.deepEqual(tree(mirror), archived);
});

test("POST /api/scan stays on this machine unless asked for the machines, and /api/data lists their status", needsRsync, async () => {
  const { w, local, server: remote } = twoMachines();
  const saved = { PATH: process.env.PATH, FAKE_SSH: process.env.FAKE_SSH };
  Object.assign(process.env, { PATH: w.env.PATH, FAKE_SSH: w.dir });
  const scans = [];
  const server = await serve(loadConfig(local.config), { port: 0, onScan: (t, machines) => scans.push(machines.map((m) => [m.name, m.ok])) });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (path) => fetch(url + path, { method: "POST" }).then((r) => r.json());
  const machines = () => fetch(`${url}/api/data`).then((r) => r.json()).then((d) => d.machines);
  try {
    assert.deepEqual((await post("/api/scan")).errors, []);
    assert.deepEqual(w.ssh(), []);
    assert.deepEqual(await machines(), [{ name: "box", host: "box", ok: false, error: null, lastAttempt: null, lastSuccess: null }]);

    assert.deepEqual((await post("/api/scan?machines=1")).errors, []);
    assert.ok(existsSync(join(remote.data, "archive")), "the server scanned");
    const [box, ...rest] = await machines();
    assert.deepEqual(rest, []);
    assert.deepEqual({ ...box, lastAttempt: "", lastSuccess: "" }, { name: "box", host: "box", ok: true, error: null, lastAttempt: "", lastSuccess: "" });
    assert.match(box.lastSuccess, ISO);
    assert.deepEqual(scans, [[], [["box", true]]]);

    // Reading the rows opens no connection.
    const connections = w.ssh().length;
    await machines();
    assert.equal(w.ssh().length, connections);
  } finally {
    server.closeAllConnections();
    server.close();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
