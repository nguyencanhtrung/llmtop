// Other machines of the user (the config's `machines`), read over ssh. Only an explicit scan syncs them: each remote
// llmtop scans its own transcripts, then rsync stages its archive under <data>/remotes/<name>, which the local
// scan ingests after publication. Nothing here runs on a timer, and a sync changes nothing on the server beyond its own scan. Only
// `machine add`, run by the user, sets a machine up: it can authorize the user's ssh key and install or update llmtop there.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { configReadError, loadConfig, normalizeMachines, ROOT } from "./config.mjs";
import { localTime, table } from "./format.mjs";
import { withLock } from "./lock.mjs";
import { MIRROR_POINTER, MIRROR_PREFIX, mirrorArchiveRoot } from "./mirror-path.mjs";
import { prepareMirror, pruneMirrorGenerations } from "./mirror.mjs";
import { compareSemver, fetchLatestVersion, registryUrl } from "./update.mjs";

export const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

// BatchMode never prompts: a missing key or unknown host key fails at once. ConnectTimeout bounds an unreachable host,
// the keep-alive a connection that died; a remote scan that answers nothing is stopped by CHILD_TIMEOUT.
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
// ponytail: one ssh or rsync is killed after 30 minutes, far above a first scan of a large machine; it becomes a
// config key when someone's machine needs longer.
const CHILD_TIMEOUT = 30 * 60 * 1000;
const TAIL = 4096;

// The remote shell reads the command line, so every word of the configured command is passed literally.
const quote = (word) => (/^[A-Za-z0-9_/.:@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
const remoteCommand = (machine, ...args) => [...machine.command.trim().split(/\s+/), ...args].map(quote).join(" ");

// Runs a program without a local shell and resolves with its exit code and the tail of its output; never rejects.
// A program still running after `timeout` ms is killed and answers { timedOut }, without waiting for what it started.
function run(cmd, args, env, timeout) {
  return new Promise((done) => {
    const got = { stdout: "", stderr: "" };
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code: null, timedOut: timeout, ...got });
    }, timeout);
    for (const k of ["stdout", "stderr"]) child[k].setEncoding("utf8").on("data", (c) => { got[k] = (got[k] + c).slice(-TAIL); });
    child.on("error", (err) => { clearTimeout(timer); done({ code: null, missing: err.code === "ENOENT", stdout: "", stderr: err.message }); });
    child.on("close", (code, signal) => { clearTimeout(timer); done({ code: code ?? signal, ...got }); });
  });
}

// One short line for status.json and the terminal: the exit code and the last two lines the program wrote to stderr.
function failure(program, r) {
  if (r.missing) return `${program} is not installed on this machine`;
  if (r.timedOut) return `${program} did not finish within ${Math.round(r.timedOut / 60000)} minutes and was stopped`;
  const tail = r.stderr.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-2).join(" | ");
  return `${program} exited with ${r.code}${tail ? `: ${tail.slice(0, 300)}` : ""}`;
}

function readStatus(dir) {
  try {
    const s = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

// Replaces a file in one rename; with `mode`, the new file has exactly those permission bits.
function writeAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, file);
}

function result(name, host, s) {
  const error = s.error ?? null;
  return { name, host, ok: Boolean(s.lastAttempt) && !error, error, lastAttempt: s.lastAttempt ?? null, lastSuccess: s.lastSuccess ?? null };
}

const scanErrorsFile = (config) => join(config.data, "scan-errors.json");

export function readScanErrors(config) {
  try {
    const raw = JSON.parse(readFileSync(scanErrorsFile(config), "utf8"));
    if (!Array.isArray(raw) || !raw.every((e) => e && typeof e === "object" && typeof e.machine === "string" && typeof e.error === "string")) return [];
    return raw;
  } catch {
    return [];
  }
}

// Replaces scan-errors.json in one rename, or deletes it when there are no errors.
export function writeScanErrors(config, machineErrors) {
  const file = scanErrorsFile(config);
  if (machineErrors.length) writeAtomic(file, `${JSON.stringify(machineErrors, null, 2)}\n`);
  else rmSync(file, { force: true });
}

// Each registered machine's last sync as status.json holds it; reads the disk only. ok is false before the first sync.
// An entry the config could not validate (kept only for the machine command, see normalizeMachines) shows that error.
export function machineSyncStatus(config) {
  return Object.entries(config.machines ?? {}).map(([name, m]) => (m.invalid ? result(name, m.host, { error: m.invalid }) : result(name, m.host, readStatus(join(config.remotes, name)))));
}

// Each registered machine's last sync status with what the last scan found wrong in its mirror added; reads the disk only.
export function machineStatus(config) {
  return withScanErrors(machineSyncStatus(config), readScanErrors(config));
}

// Sync results or statuses with what a scan found wrong in the mirrors (its totals.machineErrors) added: such a machine
// is not ok, and its error names both when the sync failed too.
export function withScanErrors(results, machineErrors) {
  return results.map((r) => {
    const found = machineErrors.filter((e) => e.machine === r.name).map((e) => e.error);
    return found.length ? { ...r, ok: false, error: [r.error, ...found].filter(Boolean).join("; ") } : r;
  });
}

const pullLock = (config, name) => join(config.data, "pull-locks", `${name}.sqlite`);
const writerLock = (config) => join(config.data, "write.lock");

async function pullArchive(config, machine, dir, env, timeout) {
  const previous = mirrorArchiveRoot(dir);
  const stage = mkdtempSync(join(dir, MIRROR_PREFIX));
  let published = false;
  try {
    // Compare contents as well as metadata. Rotation can reuse a name with
    // the same size and filesystem timestamp. No flags copy links or devices.
    const reuse = lstatSync(previous, { throwIfNoEntry: false })?.isDirectory() ? [`--link-dest=${previous}`] : [];
    const copied = await run("rsync", ["-rtc", ...reuse, "-e", `ssh ${SSH_OPTIONS.join(" ")}`,
      `${machine.host}:${machine.archive.replace(/\/+$/, "")}/`, `${stage}/`], env, timeout);
    if (copied.code !== 0) throw new Error(failure("rsync", copied));
    await prepareMirror(stage, previous);

    // Scan and show hold the same lock while resolving a published mirror.
    // A long, slow pull holds only this machine's pull lock.
    await withLock(writerLock(config), () => {
      // Prune generated directories only, so existing conventional mirrors remain readable by older versions.
      pruneMirrorGenerations(dir, stage, previous);
      writeAtomic(join(dir, MIRROR_POINTER), `${basename(stage)}\n`);
      published = true;
    });
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true });
  }
}

// A failed remote scan can still yield a valid archive from the last scan.
// Keep the scan error and advance lastSuccess only after publishing that archive.
async function syncOne(config, name, env, timeout) {
  const machine = config.machines[name];
  const dir = join(config.remotes, name);
  try {
    return await withLock(pullLock(config, name), async () => {
      // A long-lived dashboard or a waiting pull can retain a registration
      // that another process removed or changed while it was waiting.
      const current = loadConfig(config.configPath, env).machines[name];
      if (!current || current.host !== machine.host || current.archive !== machine.archive || current.command !== machine.command) {
        throw new Error("machine registration changed; reload llmtop before syncing");
      }
      const status = { host: machine.host, lastAttempt: new Date().toISOString(), lastSuccess: readStatus(dir).lastSuccess ?? null, error: null };
      try {
        mkdirSync(dir, { recursive: true });
        // env works in shells that do not accept VAR=value before a command.
        const scanned = await run("ssh", [...SSH_OPTIONS, machine.host, `env LLMTOP_NO_SYNC=1 ${remoteCommand(machine, "scan")}`], env, timeout);
        if (scanned.missing || scanned.timedOut || scanned.code === 255) throw new Error(failure("ssh", scanned));
        await pullArchive(config, machine, dir, env, timeout);
        status.lastSuccess = new Date().toISOString();
        if (scanned.code !== 0) status.error = `the scan on ${machine.host} failed (${failure(machine.command, scanned)}); its archive was copied as its last scan left it`;
      } catch (err) {
        status.error = err.message;
      }
      writeAtomic(join(dir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);
      return result(name, machine.host, status);
    });
  } catch (err) {
    return result(name, machine.host, { ...readStatus(dir), error: err.message });
  }
}

// The machines a sync reaches: none under LLMTOP_NO_SYNC=1 (set for the remote scans, so two machines that register
// each other do not call back).
export const syncNames = (config, env = process.env) => (env.LLMTOP_NO_SYNC === "1" ? [] : Object.keys(config.machines ?? {}));

// Syncs every registered machine at once and resolves with one result per machine; a machine that fails keeps its
// mirror and its last success, and holds up no other. onProgress({ done, total }) counts the machines finished, from 0.
export async function syncMachines(config, { onProgress = () => {}, env = process.env, timeout = CHILD_TIMEOUT } = {}) {
  const names = syncNames(config, env);
  let done = 0;
  onProgress({ done, total: names.length });
  return Promise.all(names.map(async (name) => {
    const r = await syncOne(config, name, env, timeout);
    onProgress({ done: ++done, total: names.length });
    return r;
  }));
}

// What a sync did, one line per machine; failures are reported apart, with the age of the data still shown.
export function machineReport(results, timeZone) {
  const at = localTime(timeZone);
  const lines = [];
  const errors = [];
  for (const r of results) {
    if (r.ok) lines.push(`machine ${r.name} (${r.host}): synced`);
    else errors.push(`machine ${r.name} (${r.host}): ${r.error}; ${r.lastSuccess ? `showing data from ${at(r.lastSuccess)}` : "no data from it yet"}`);
  }
  return { lines, errors };
}

// One ssh connection that asks the remote llmtop for its version, to tell a registration that will not sync and why.
// `reason` names the failures `machine add` can fix: "host-key", "key" or "command".
export async function checkMachine(machine, { env = process.env } = {}) {
  const r = await run("ssh", [...SSH_OPTIONS, machine.host, remoteCommand(machine, "--version")], env, CHILD_TIMEOUT);
  const version = r.code === 0 ? r.stdout.trim().split("\n").at(-1).match(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] : null;
  if (version) return { ok: true, version };
  let reason = null;
  let hint = `\`${machine.command} --version\` did not answer on ${machine.host}: register the machine with --command /full/path/to/llmtop`;
  if (r.missing) hint = "install an OpenSSH client (ssh) on this machine";
  else if (r.code === 255 && /host key verification failed/i.test(r.stderr)) {
    reason = "host-key";
    hint = `the host key is not known yet, or changed: run \`ssh ${machine.host}\` to see which and accept a new one`;
  }
  else if (r.code === 255 && /permission denied/i.test(r.stderr)) {
    reason = "key";
    hint = `no key was accepted without a prompt: load yours into the agent (\`ssh-add\`) or authorize it on the server (\`ssh-copy-id ${machine.host}\`); \`ssh-keygen\` makes one`;
  }
  else if (r.code === 255) hint = `ssh could not reach ${machine.host}: check the name, the network and ~/.ssh/config`;
  else if (r.code === 127 || /not found|no such file/i.test(r.stderr)) {
    reason = "command";
    hint = `llmtop is not on the PATH of a non-interactive ssh session: register the machine with --command /full/path/to/llmtop (with a Node version manager, --command "/full/path/to/node /full/path/to/llmtop")`;
  }
  return { ok: false, error: failure("ssh", r), hint, reason };
}

// Finds llmtop on the server, or installs it with the server's npm, and prints the command that runs it without a
// PATH. Any suitable Node of nvm counts, not only its default; one that has llmtop comes first. Never sudo: a global
// npm folder the user cannot write is replaced by ~/.local. No single quote or backslash may appear in it, so that its
// quoting reads the same in sh and fish. Node is stored by its real path, as shims and per-shell links (asdf, fnm) need
// a session's environment, but not inside a Homebrew Cellar, whose path changes at every upgrade. pnpm and bun set
// their PATH in rc files that only interactive shells read.
const SETUP = `say() { echo; echo "llmtop-setup $1"; }
PATH=$PATH:$HOME/.local/share/pnpm:$HOME/Library/pnpm:$HOME/.bun/bin
n= seen=no-node
for c in "$(command -v node)" "$HOME"/.nvm/versions/node/*/bin/node; do
  [ -x "$c" ] || continue
  seen=old-node
  "$c" -e "const [a, b] = process.versions.node.split(/[.]/).map(Number); process.exit(a >= 24 || (a === 22 && b >= 18) ? 0 : 1)" || continue
  x=$("$c" -p process.execPath)
  case $x in */Cellar/*) ;; *) c=$x ;; esac
  [ "$n" ] || n=$c
  [ -x "$(dirname "$c")/llmtop" ] && n=$c && break
done
[ "$n" ] || { say $seen; exit 0; }
PATH=$(dirname "$n"):$PATH; export PATH
found=$(command -v llmtop) && found=$("$n" -p "fs.realpathSync(process.argv[1])" "$found") && "$n" "$found" --version >/dev/null 2>&1 && { say "found $n $found"; exit 0; }
llmtop --version >/dev/null 2>&1 && { say other; exit 0; }
p=$(npm prefix -g) || { say no-npm; exit 0; }
[ -w "$p/lib/node_modules" ] || { [ -w "$p" ] && [ ! -e "$p/lib/node_modules" ]; } || p=$HOME/.local
npm install -g --prefix "$p" llmtop@latest >&2 || exit 1
say "installed $n $p/lib/node_modules/llmtop/bin/llmtop.mjs"`;

// Runs SETUP in the user's login shell on the server, not an interactive one: its rc files may start anything.
// What the server answers becomes a command line of ssh, so only plain absolute paths are taken: never an option.
const PLAIN_PATH = /^\/[A-Za-z0-9_/.:@%+,-]+$/;
async function setupMachine(machine, { env }) {
  const command = `exec $SHELL -lc ${quote(`exec sh -c ${quote(SETUP)}`)}`;
  const r = await run("ssh", [...SSH_OPTIONS, machine.host, command], env, CHILD_TIMEOUT);
  const [, state, rest] = r.stdout.match(/^llmtop-setup (found|installed|other|no-node|old-node|no-npm)(?: (.*))?$/m) ?? [];
  if (r.code !== 0 || !state) return { error: failure("ssh", r) };
  if (state === "no-node" || state === "old-node") return { error: `${machine.host} has ${state === "no-node" ? "no Node.js" : "a Node.js that is too old"}; install Node.js 22.18+ or 24+ there` };
  if (state === "no-npm") return { error: `npm does not run on ${machine.host}; install it or llmtop there` };
  if (state === "other") return { error: `${machine.host} has an llmtop that only runs with its login PATH` };
  const paths = (rest ?? "").split(" ");
  if (paths.length !== 2 || !paths.every((p) => PLAIN_PATH.test(p))) return { error: `llmtop on ${machine.host} is in a path a machine's command cannot hold` };
  return { state, command: paths.join(" ") };
}

// `machine add`'s check, with what it can fix fixed on the way. The prompts (host key, password) are ssh's own, on the
// terminal; llmtop never sees the password. A configured --command is the user's choice: nothing is installed then.
async function prepareMachine(machine, { env, out, interactive, install }) {
  let check = await checkMachine(machine, { env });
  const attended = (cmd, args) => spawnSync(cmd, args, { env, stdio: "inherit" });
  if (check.reason === "host-key" && interactive) {
    attended("ssh", ["-o", "PreferredAuthentications=publickey", machine.host, "true"]);
    check = await checkMachine(machine, { env });
  }
  if (check.reason === "key" && interactive) {
    out.write(`authorizing your ssh key on ${machine.host}, so that scans need no password…\n`);
    attended("ssh-copy-id", [machine.host]);
    check = await checkMachine(machine, { env });
  }
  if (check.reason !== "command" || !install) return check;
  out.write(`looking for llmtop on ${machine.host}, installing it if missing…\n`);
  const setup = await setupMachine(machine, { env });
  if (setup.error) return { ...check, error: `llmtop could not be set up: ${setup.error}`, hint: "fix that, run `llmtop machine remove` and add the machine again; or register it with --command /full/path/to/llmtop" };
  out.write(`${setup.state} llmtop on ${machine.host}\n`);
  check = await checkMachine({ ...machine, command: setup.command }, { env });
  return { ...check, command: setup.command };
}

// Compares a working machine and this one with the latest release. An older machine is updated by its own `llmtop
// update` (which knows its package manager and restarts its server), unless --command makes it the user's to manage;
// this machine is only reminded. Answers with the machine's check, made again after an update.
async function matchVersions(machine, check, { env, out, err, update }) {
  const latest = await fetchLatestVersion({ registry: registryUrl(env) }).then((v) => (compareSemver(v, v), v)).catch((e) => {
    err.write(`note: could not look up the latest llmtop (${e.message})\n`);
    return null;
  });
  if (latest && compareSemver(check.version, latest) < 0 && update) {
    out.write(`updating llmtop ${check.version} on ${machine.host} to ${latest}…\n`);
    // The same session as a scan's, so the copy that scans is the one updated; for the full path SETUP stored, with
    // that copy's npm folder (also ~/.local) and Node.
    const [, node, prefix] = machine.command.match(/^(\S+) (\S+)\/lib\/node_modules\/llmtop\/bin\/llmtop\.mjs$/) ?? [];
    const line = `env LLMTOP_NO_SYNC=1 ${prefix ? `"PATH=${dirname(node)}:$PATH" ${quote(`npm_config_prefix=${prefix}`)} ` : ""}${remoteCommand(machine, "update")}`;
    const r = await run("ssh", [...SSH_OPTIONS, machine.host, line], env, CHILD_TIMEOUT);
    if (r.code !== 0) err.write(`warning: llmtop update on ${machine.host}: ${failure("ssh", r)}\n`);
    check = await checkMachine(machine, { env });
    if (!check.ok) return check;
  }
  const newest = latest ?? (compareSemver(check.version, VERSION) > 0 ? check.version : VERSION);
  if (compareSemver(check.version, newest) < 0) err.write(`note: ${machine.host} has llmtop ${check.version}, older than ${newest}; run \`llmtop update\` there\n`);
  if (compareSemver(VERSION, newest) < 0) err.write(`note: this machine has llmtop ${VERSION}, older than ${newest}; run \`llmtop update\` here\n`);
  return check;
}

// Rewrites the config file with `change` applied to its JSON: every other key is kept, a missing file or folder is
// created, a symlinked config stays a symlink, and the file is replaced in one rename with its permission bits kept.
function editConfig(config, change) {
  const file = existsSync(config.configPath) ? realpathSync(config.configPath) : config.configPath;
  let raw = {};
  let mode;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
    mode = statSync(file).mode & 0o777;
  } catch (err) {
    if (err.code !== "ENOENT") throw configReadError(file, err);
  }
  change(raw);
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, mode);
}

const MACHINE_USAGE = `usage: llmtop machine add <name> <host> [--command <cmd>] [--archive <path>]
       llmtop machine list [--json]
       llmtop machine remove <name>`;

export async function machineCommand({ config, positional, options = {}, out, err = process.stderr, env = process.env, interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY) }) {
  const [action, name, host] = positional;
  if (action === "list" && positional.length === 1) {
    const rows = machineStatus(config);
    const at = localTime(config.timeZone);
    if (options.json) out.write(`${JSON.stringify(rows, null, 1)}\n`);
    else if (!rows.length) out.write("no machines registered; add one with `llmtop machine add <name> <host>`\n");
    else out.write(`${table(rows, [["machine", (r) => r.name], ["host", (r) => r.host], ["last sync", (r) => at(r.lastSuccess) || "never"], ["last error", (r) => r.error ?? ""]])}\n`);
    return 0;
  }
  if (action === "add" && positional.length === 3) {
    const entry = { host };
    if (options.command !== undefined) entry.command = options.command;
    if (options.archive !== undefined) entry.archive = options.archive;
    const machine = normalizeMachines({ [name]: entry }, "machine add")[name];
    // A second host under a registered name, or over a mirror left behind, would mix two machines' data.
    if (Object.hasOwn(config.machines ?? {}, name) || existsSync(join(config.remotes, name))) throw new Error(`machine ${name} already exists; run \`llmtop machine remove ${name}\` first`);
    if (Object.values(config.providers ?? {}).some((p) => p.roots?.some((r) => r.label === name))) throw new Error(`${name} is already the label of a folder in providers.<name>.roots; pick another name`);
    editConfig(config, (raw) => { raw.machines = { ...raw.machines, [name]: entry }; });
    out.write(`registered machine ${name} (${host}) in ${config.configPath}\n`);
    let check = await prepareMachine(machine, { env, out, interactive, install: options.command === undefined });
    const { command = machine.command } = check;
    // Only while it is still registered: `machine remove` may have run during a long install.
    if (check.command) editConfig(config, (raw) => { if (raw.machines?.[name]) raw.machines[name] = { ...entry, command }; });
    if (check.ok) check = await matchVersions({ ...machine, command }, check, { env, out, err, update: options.command === undefined });
    if (check.ok) {
      out.write(`${host} answers with llmtop ${check.version}; \`llmtop scan\` now reads it too\n`);
      return 0;
    }
    err.write(`warning: ${name} stays registered, but the check failed: ${check.error}\nhint: ${check.hint}\n`);
    return 1;
  }
  if (action === "remove" && positional.length === 2) {
    const dir = resolve(config.remotes, name);
    const registered = Object.hasOwn(config.machines ?? {}, name);
    // Only a folder directly inside <data>/remotes is ever deleted; an entry with any other name is only unregistered.
    const mirrored = dirname(dir) === resolve(config.remotes) && basename(dir) === name;
    if (!registered && !mirrored) throw new Error(`not a machine name: ${name}`);
    if (!registered && !existsSync(dir)) throw new Error(`no machine named ${name}; see \`llmtop machine list\``);
    const remove = () => withLock(writerLock(config), () => {
      if (registered) {
        editConfig(config, (raw) => {
          if (!raw.machines) return;
          delete raw.machines[name];
          if (!Object.keys(raw.machines).length) delete raw.machines;
        });
      }
      if (mirrored) rmSync(dir, { recursive: true, force: true });
      const stored = readScanErrors(config);
      const kept = stored.filter((e) => e.machine !== name);
      if (kept.length !== stored.length) writeScanErrors(config, kept);
    });
    if (mirrored) await withLock(pullLock(config, basename(dir)), remove);
    else await remove();
    out.write(`removed machine ${name} and its copied archive; run \`llmtop scan\` to drop its records from the database\n`);
    return 0;
  }
  err.write(`${MACHINE_USAGE}\n`);
  return 2;
}
