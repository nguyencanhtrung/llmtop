#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfigDir, defaultConfigPath, loadConfig, ROOT } from "../src/config.mjs";
import { digestCommand } from "../src/digest-command.mjs";
import { localTime } from "../src/format.mjs";
import { machineCommand, machineReport, machineSyncStatus, syncMachines, syncNames, withScanErrors } from "../src/machines.mjs";
import { pricesCommand } from "../src/prices-command.mjs";
import { startCommand, stopCommand, writeServerState } from "../src/process.mjs";
import { readFileSync as readStdin } from "node:fs";
import { statuslineCommand } from "../src/quota.mjs";
import { readStatusLineState, setupStatusLine } from "../src/statusline-setup.mjs";
import { rootErrorLines, scan, scanReport } from "../src/scan.mjs";
import { serve } from "../src/serve.mjs";
import { sessionsCommand } from "../src/sessions-command.mjs";
import { show } from "../src/show.mjs";
import { uninstallCommand } from "../src/uninstall.mjs";
import { updateCommand } from "../src/update.mjs";
import { usageCommand } from "../src/usage-command.mjs";

const { version: VERSION } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

const USAGE = `usage: llmtop <command> [options]

  scan                                  sync the registered machines, archive new transcript lines and ingest them
  machine add <name> <host> [--command <cmd>] [--archive <path>]
                                        register another machine of yours, read over ssh by scan;
                                        without --command, installs or updates llmtop there
  machine list [--json]                 the registered machines with their last sync and last scan error
  machine remove <name>                 forget a machine and delete its copied archive
  show <session>:<line>                 print one archived record
  sessions [--cwd path] [--limit n] [--tail] [--no-scan] [--json]
                                        recent sessions, optionally filtered by working directory
  digest [--cwd path] [--project id] [--days n | --since YYYY-MM-DD] [--search text]
         [--limit n] [--no-scan] [--json]  owner messages and compactions for session retrospectives
  usage [--days n | --since d --until d] [--by day|model|provider|machine|effort|project|session|hour|tool|skill|subagent]
        [--provider name] [--machine name] [--project name] [--model family] [--effort level]
                                        usage and cost; --machine takes a registered machine, the label
                                        of an extra folder, or local for this machine
  statusline [--then <command>]         Claude Code statusLine command: save the plan limits from stdin, then print them or run <command> on the same input
  prices                                the price table checked against the host's cost records
  serve [--port n] [--daemon]           the built dashboard on http://localhost:<port>
  start [--port n] [--statusline yes|no]
                                        start the dashboard in the background; --statusline answers the one-time Claude Code statusLine offer,
                                        even while a server runs (with update --statusline, the only non-interactive way to apply it)
  stop                                  stop the running llmtop serve process
  update [--check] [--force] [--statusline yes|no]
                                        check npmjs or upgrade llmtop to the latest version; --statusline answers the one-time
                                        Claude Code statusLine offer, also when already up to date
                                        (with start --statusline, the only non-interactive way to apply it)
  uninstall [--purge] [--dry-run] [--yes]
                                        stop llmtop and remove the global installation

Options:
  -h, --help                            show this help message
  -v, --version                         show version (${VERSION})

Listing commands and update --check accept --json. Config and data default to ~/.config/llmtop
(override with LLMTOP_CONFIG and LLMTOP_DATA). LLMTOP_NO_SYNC=1 keeps scan on this machine.`;

function loadConfigOrDefault() {
  try {
    return loadConfig();
  } catch {
    // an invalid unrelated field must not hide the statusLine state: the stored original keeps running and uninstall restores it
    return {
      claudeStatusLine: readStatusLineState(defaultConfigPath()),
      configPath: defaultConfigPath(),
      data: process.env.LLMTOP_DATA || join(defaultConfigDir(), "data"),
      providers: {},
    };
  }
}

function parsePort(options, config) {
  const port = options.port === undefined ? config.port : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError(`--port needs a port number, got ${options.port}`);
  }
  return port;
}

// A read command that meets a database from an older schema rebuilds it from the archive once, then answers.
// Only readDb's LLMTOP_DB_OLDER error triggers this; a missing or newer database keeps its own error.
function rebuildingIfStale(run) {
  return async (args) => {
    try {
      return await run(args);
    } catch (err) {
      if (err?.code !== "LLMTOP_DB_OLDER") throw err;
      process.stderr.write("llmtop: database schema changed, rebuilding from the archive…\n");
      for (const e of rootErrorLines(await scan(args.config))) process.stderr.write(`${e}\n`);
      return run(args);
    }
  };
}

const COMMANDS = {
  async scan({ config, out }) {
    const names = syncNames(config);
    if (names.length) out.write(`syncing ${names.join(", ")}…\n`);
    const synced = await syncMachines(config);
    const t = await scan(config).catch((err) => {
      reportMachines(synced, config, out);
      throw err;
    });
    // Each synced machine has a line; without a sync, only a machine whose mirror the scan found a problem with.
    const machines = names.length ? synced : machineSyncStatus(config).filter((m) => t.machineErrors.some((e) => e.machine === m.name));
    reportMachines(withScanErrors(machines, t.machineErrors), config, out);
    reportScan(t, out);
    return t.prices.errors.length ? 1 : 0;
  },
  show: rebuildingIfStale(async ({ config, positional, out }) => {
    out.write(`${await show(config, positional[0])}\n`);
  }),
  sessions: rebuildingIfStale(sessionsCommand),
  digest: digestCommand,
  usage: rebuildingIfStale(usageCommand),
  async serve({ config, options, out }) {
    const port = parsePort(options, config);
    if (options.daemon) {
      return startCommand({ config, options: { ...options, port }, out });
    }
    if (process.env.LLMTOP_DAEMON === "1") {
      process.on("SIGHUP", () => {});
    }
    const at = localTime(config.timeZone);
    const server = await serve(config, {
      port,
      onScan: (t, machines = []) => {
        const prefix = `${at(new Date().toISOString())}  `;
        reportMachines(machines, config, out, prefix);
        reportScan(t, out, prefix);
      },
    });
    const cleanup = writeServerState(config, {
      pid: process.pid,
      port: server.address().port,
      version: VERSION,
      token: process.env.LLMTOP_DAEMON_TOKEN,
      daemon: process.env.LLMTOP_DAEMON === "1",
    });
    server.once("close", cleanup);
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      cleanup();
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    out.write(`dashboard at http://localhost:${server.address().port}: its Refresh button scans again, Ctrl+C to stop\n`);
  },
  async start({ config, options, out }) {
    const port = parsePort(options, config);
    return startCommand({ config, options: { ...options, port }, out });
  },
  statusline: ({ config, options, out }) => statuslineCommand({ config, options, out, input: readStdin(0) }),
  // Internal: the statusLine step of `llmtop update`, run by the new binary. Not a public command.
  async "setup-statusline"({ config, options, out }) {
    await setupStatusLine({ config, flag: options.statusline, out });
  },
  prices: rebuildingIfStale(pricesCommand),
  machine: machineCommand,
  stop: stopCommand,
  update: updateCommand,
  uninstall: uninstallCommand,
};

// Options are --name value or --flag; FLAGS lists the ones without a value.
const FLAGS = new Set(["json", "check", "force", "purge", "dry-run", "yes", "daemon", "tail", "no-scan"]);
const LENIENT_CONFIG_COMMANDS = new Set(["stop", "update", "uninstall", "statusline", "setup-statusline"]);
function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-y") {
      options.yes = true;
      continue;
    }
    if (arg === "-d") {
      options.daemon = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (FLAGS.has(name)) options[name] = true;
    else if (i + 1 < argv.length) options[name] = argv[++i];
    else throw new UsageError(`option --${name} needs a value`);
  }
  return { positional, options };
}

class UsageError extends Error {}

function reportScan(t, out, prefix = "") {
  const { lines, errors } = scanReport(t);
  for (const l of lines) out.write(`${prefix}${l}\n`);
  for (const e of errors) process.stderr.write(`${prefix}${e}\n`);
}

function reportMachines(results, config, out, prefix = "") {
  const { lines, errors } = machineReport(results, config.timeZone);
  for (const l of lines) out.write(`${prefix}${l}\n`);
  for (const e of errors) process.stderr.write(`${prefix}${e}\n`);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "-v" || command === "--version" || command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const run = COMMANDS[command];
  if (!run) {
    process.stderr.write(`${command ? `unknown command: ${command}\n\n` : ""}${USAGE}\n`);
    return 2;
  }
  const { positional, options } = parseArgs(rest);
  if (options.statusline !== undefined && !["yes", "no"].includes(options.statusline)) throw new UsageError(`--statusline needs yes or no, got ${options.statusline}`);
  const config = LENIENT_CONFIG_COMMANDS.has(command) ? loadConfigOrDefault() : loadConfig(undefined, process.env, { tolerantMachines: command === "machine" });
  return (await run({ config, positional, options, out: process.stdout })) ?? 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`${err instanceof UsageError ? `${err.message}\n\n${USAGE}` : `error: ${err.message}`}\n`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
}
