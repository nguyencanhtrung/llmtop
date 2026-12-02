// Other machines of the user (the config's `machines`), read over ssh. Only an explicit scan syncs them: each remote
// llmtop scans its own transcripts, then rsync mirrors its archive into <data>/remotes/<name>/archive, which the local
// scan ingests. Nothing here runs on a timer, and nothing is installed or changed on the server beyond its own scan.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { normalizeMachines } from "./config.mjs";
import { localTime, table } from "./format.mjs";

// BatchMode never prompts: a missing key or unknown host key fails at once. ConnectTimeout bounds an unreachable host,
// the keep-alive a connection that died; a remote scan that answers nothing is stopped by CHILD_TIMEOUT.
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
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

// Each registered machine's last sync as status.json holds it; reads the disk only. ok is false before the first sync.
// An entry the config could not validate (kept only for the machine command, see normalizeMachines) shows that error.
export function machineStatus(config) {
  return Object.entries(config.machines ?? {}).map(([name, m]) => (m.invalid ? result(name, m.host, { error: m.invalid }) : result(name, m.host, readStatus(join(config.remotes, name)))));
}

// Sync results or statuses with what a scan found wrong in the mirrors (its totals.machineErrors) added: such a machine
// is not ok, and its error names both when the sync failed too.
export function withScanErrors(results, machineErrors) {
  return results.map((r) => {
    const found = machineErrors.filter((e) => e.machine === r.name).map((e) => e.error);
    return found.length ? { ...r, ok: false, error: [r.error, ...found].filter(Boolean).join("; ") } : r;
  });
}

// ssh exits with 255 for its own failures (unreachable, no key accepted); any other code is the remote command's.
// rsync never deletes or rewrites in place: a file gone on the server stays in the mirror, and each file is replaced whole.
// -rt copies regular files and folders only, with their times: a symlink, device or special file on the server is left there.
// lastSuccess is the last time the mirror was brought up to date; a failed remote scan with a working rsync still moves it,
// with the scan's error kept, since the mirror then holds what that machine's own last scan archived.
async function syncOne(config, name, env, timeout) {
  const machine = config.machines[name];
  const dir = join(config.remotes, name);
  const status = { host: machine.host, lastAttempt: new Date().toISOString(), lastSuccess: readStatus(dir).lastSuccess ?? null, error: null };
  try {
    mkdirSync(dir, { recursive: true });
    // `env` sets the variable in any login shell (sh, csh, fish), where VAR=value before a command does not.
    const scanned = await run("ssh", [...SSH_OPTIONS, machine.host, `env LLMTOP_NO_SYNC=1 ${remoteCommand(machine, "scan")}`], env, timeout);
    if (scanned.missing || scanned.timedOut || scanned.code === 255) {
      status.error = failure("ssh", scanned);
    } else {
      const copied = await run("rsync", ["-rt", "-e", `ssh ${SSH_OPTIONS.join(" ")}`, `${machine.host}:${machine.archive.replace(/\/+$/, "")}/`, `${join(dir, "archive")}/`], env, timeout);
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
  return result(name, machine.host, status);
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
export async function checkMachine(machine, { env = process.env } = {}) {
  const r = await run("ssh", [...SSH_OPTIONS, machine.host, remoteCommand(machine, "--version")], env, CHILD_TIMEOUT);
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
// created, a symlinked config stays a symlink, and the file is replaced in one rename with its permission bits kept.
function editConfig(config, change) {
  const file = existsSync(config.configPath) ? realpathSync(config.configPath) : config.configPath;
  let raw = {};
  let mode;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
    mode = statSync(file).mode & 0o777;
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`cannot read config ${file}: ${err.message}`);
  }
  change(raw);
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, mode);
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
    // A second host under a registered name, or over a mirror left behind, would mix two machines' data.
    if (Object.hasOwn(config.machines ?? {}, name) || existsSync(join(config.remotes, name))) throw new Error(`machine ${name} already exists; run \`llmtop machine remove ${name}\` first`);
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
    const registered = Object.hasOwn(config.machines ?? {}, name);
    // Only a folder directly inside <data>/remotes is ever deleted; an entry with any other name is only unregistered.
    const mirrored = dirname(dir) === resolve(config.remotes);
    if (!registered && !mirrored) throw new Error(`not a machine name: ${name}`);
    if (!registered && !existsSync(dir)) throw new Error(`no machine named ${name}; see \`llmtop machine list\``);
    if (registered) {
      editConfig(config, (raw) => {
        delete raw.machines[name];
        if (!Object.keys(raw.machines).length) delete raw.machines;
      });
    }
    if (mirrored) rmSync(dir, { recursive: true, force: true });
    out.write(`removed machine ${name} and its copied archive; run \`llmtop scan\` to drop its records from the database\n`);
    return 0;
  }
  err.write(`${MACHINE_USAGE}\n`);
  return 2;
}
