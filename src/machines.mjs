// Other machines of the user (the config's `machines`), read over ssh. Only an explicit scan syncs them: each remote
// llmtop scans its own transcripts, then rsync mirrors its archive into <data>/remotes/<name>/archive, which the local
// scan ingests. Nothing here runs on a timer, and nothing is installed or changed on the server beyond its own scan.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readArchiveVersion } from "./archive.mjs";
import { normalizeMachines } from "./config.mjs";
import { localTime, table } from "./format.mjs";

// BatchMode never prompts: a missing key or unknown host key fails at once. ConnectTimeout bounds an unreachable host,
// the keep-alive a connection that died; a remote scan itself may run for minutes and has no limit.
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
const TAIL = 4096;

// The remote shell reads the command line, so every word of the configured command is passed literally.
const quote = (word) => (/^[A-Za-z0-9_/.:@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
const remoteCommand = (machine, ...args) => [...machine.command.trim().split(/\s+/), ...args].map(quote).join(" ");

// Runs a program without a local shell and resolves with its exit code and the tail of its output; never rejects.
function run(cmd, args, env) {
  return new Promise((done) => {
    const got = { stdout: "", stderr: "" };
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    for (const k of ["stdout", "stderr"]) child[k].setEncoding("utf8").on("data", (c) => { got[k] = (got[k] + c).slice(-TAIL); });
    child.on("error", (err) => done({ code: null, missing: err.code === "ENOENT", stdout: "", stderr: err.message }));
    child.on("close", (code, signal) => done({ code: code ?? signal, ...got }));
  });
}

// One short line for status.json and the terminal: the exit code and the last two lines the program wrote to stderr.
function failure(program, r) {
  if (r.missing) return `${program} is not installed on this machine`;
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

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// A mirror the scan leaves out (written by a newer archive format) is this machine's error when the sync itself has none.
function mirrorError(dir) {
  try {
    readArchiveVersion(join(dir, "archive"));
    return null;
  } catch (err) {
    return err.message;
  }
}

function result(name, host, s, dir) {
  const error = s.error ?? mirrorError(dir);
  return { name, host, ok: Boolean(s.lastAttempt) && !error, error, lastAttempt: s.lastAttempt ?? null, lastSuccess: s.lastSuccess ?? null };
}

// Each registered machine's last sync as status.json holds it; reads the disk only. ok is false before the first sync.
export function machineStatus(config) {
  return Object.entries(config.machines ?? {}).map(([name, m]) => result(name, m.host, readStatus(join(config.remotes, name)), join(config.remotes, name)));
}

// ssh exits with 255 for its own failures (unreachable, no key accepted); any other code is the remote command's.
// rsync never deletes or rewrites in place: a file gone on the server stays in the mirror, and each file is replaced whole.
// lastSuccess is the last time the mirror was brought up to date; a failed remote scan with a working rsync still moves it,
// with the scan's error kept, since the mirror then holds what that machine's own last scan archived.
async function syncOne(config, name, env) {
  const machine = config.machines[name];
  const dir = join(config.remotes, name);
  const status = { host: machine.host, lastAttempt: new Date().toISOString(), lastSuccess: readStatus(dir).lastSuccess ?? null, error: null };
  try {
    mkdirSync(dir, { recursive: true });
    const scanned = await run("ssh", [...SSH_OPTIONS, machine.host, `LLMTOP_NO_SYNC=1 ${remoteCommand(machine, "scan")}`], env);
    if (scanned.missing || scanned.code === 255) {
      status.error = failure("ssh", scanned);
    } else {
      const copied = await run("rsync", ["-a", "-e", `ssh ${SSH_OPTIONS.join(" ")}`, `${machine.host}:${machine.archive.replace(/\/+$/, "")}/`, `${join(dir, "archive")}/`], env);
      if (copied.code !== 0) {
        status.error = failure("rsync", copied);
      } else {
        status.lastSuccess = new Date().toISOString();
        if (scanned.code !== 0) status.error = `the scan on ${machine.host} failed (${failure(machine.command, scanned)}); its archive was copied as its last scan left it`;
      }
    }
    writeAtomic(join(dir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);
  } catch (err) {
    status.error = err.message;
  }
  return result(name, machine.host, status, dir);
}

// Syncs every registered machine at once and resolves with one result per machine; a machine that fails keeps its
// mirror and its last success, and holds up no other. LLMTOP_NO_SYNC=1 (set for the remote scans, so two machines
// that register each other do not call back) skips the sync: the result is then empty.
export async function syncMachines(config, { onProgress = () => {}, env = process.env } = {}) {
  const names = env.LLMTOP_NO_SYNC === "1" ? [] : Object.keys(config.machines ?? {});
  let done = 0;
  return Promise.all(names.map(async (name) => {
    const r = await syncOne(config, name, env);
    onProgress({ name, done: ++done, total: names.length });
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
export async function checkMachine(machine, { env = process.env } = {}) {
  const r = await run("ssh", [...SSH_OPTIONS, machine.host, remoteCommand(machine, "--version")], env);
  const version = r.code === 0 ? r.stdout.trim().split("\n").at(-1) : "";
  if (/^\d+\.\d+\.\d+/.test(version)) return { ok: true, version };
  let hint = `\`${machine.command} --version\` did not answer on ${machine.host}: register the machine with --command /full/path/to/llmtop`;
  if (r.missing) hint = "install an OpenSSH client (ssh) on this machine";
  else if (r.code === 255 && /host key verification failed/i.test(r.stderr)) hint = `the host key is not known yet: run \`ssh ${machine.host}\` once and accept it`;
  else if (r.code === 255 && /permission denied/i.test(r.stderr)) hint = `no key was accepted without a prompt: load yours into the agent (\`ssh-add\`) or authorize it on the server (\`ssh-copy-id ${machine.host}\`)`;
  else if (r.code === 255) hint = `ssh could not reach ${machine.host}: check the name, the network and ~/.ssh/config`;
  else if (r.code === 127 || /not found|no such file/i.test(r.stderr)) hint = `llmtop is not on the PATH of a non-interactive ssh session: register the machine with --command /full/path/to/llmtop (with a Node version manager, --command "/full/path/to/node /full/path/to/llmtop")`;
  return { ok: false, error: failure("ssh", r), hint };
}

// Rewrites the config file with `change` applied to its JSON: every other key is kept, a missing file or folder is
// created, a symlinked config stays a symlink, and the file is replaced in one rename.
function editConfig(config, change) {
  const file = existsSync(config.configPath) ? realpathSync(config.configPath) : config.configPath;
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`cannot read config ${file}: ${err.message}`);
  }
  change(raw);
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
}

const MACHINE_USAGE = `usage: llmtop machine add <name> <host> [--command <cmd>] [--archive <path>]
       llmtop machine list [--json]
       llmtop machine remove <name>`;

export async function machineCommand({ config, positional, options = {}, out, err = process.stderr, env = process.env }) {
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
    editConfig(config, (raw) => { raw.machines = { ...raw.machines, [name]: entry }; });
    out.write(`registered machine ${name} (${host}) in ${config.configPath}\n`);
    const check = await checkMachine(machine, { env });
    if (check.ok) {
      out.write(`${host} answers with llmtop ${check.version}; \`llmtop scan\` now reads it too\n`);
      return 0;
    }
    err.write(`warning: ${name} stays registered, but the check failed: ${check.error}\nhint: ${check.hint}\n`);
    return 1;
  }
  if (action === "remove" && positional.length === 2) {
    const dir = resolve(config.remotes, name);
    // Only a folder directly inside <data>/remotes is ever deleted.
    if (dirname(dir) !== resolve(config.remotes)) throw new Error(`not a machine name: ${name}`);
    const registered = Object.hasOwn(config.machines ?? {}, name);
    if (!registered && !existsSync(dir)) throw new Error(`no machine named ${name}; see \`llmtop machine list\``);
    if (registered) {
      editConfig(config, (raw) => {
        delete raw.machines[name];
        if (!Object.keys(raw.machines).length) delete raw.machines;
      });
    }
    rmSync(dir, { recursive: true, force: true });
    out.write(`removed machine ${name} and its copied archive; run \`llmtop scan\` to drop its records from the database\n`);
    return 0;
  }
  err.write(`${MACHINE_USAGE}\n`);
  return 2;
}
