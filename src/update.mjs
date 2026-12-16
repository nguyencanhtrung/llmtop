import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.mjs";
import { detectInstallMode, runPackageManager } from "./install.mjs";
import { setupStatusLine } from "./statusline-setup.mjs";
import { findRunningServers, stopRunningServers } from "./process.mjs";

const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

function parseSemver(raw) {
  if (typeof raw !== "string") throw new Error(`invalid version: ${raw}`);
  const cleaned = raw.trim().replace(/^v/, "").split("+")[0];
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) throw new Error(`invalid semver: ${raw}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (pa.pre[i] === undefined) return -1;
    if (pb.pre[i] === undefined) return 1;
    const na = /^\d+$/.test(pa.pre[i]);
    const nb = /^\d+$/.test(pb.pre[i]);
    if (na && nb) {
      const va = Number(pa.pre[i]);
      const vb = Number(pb.pre[i]);
      if (va !== vb) return va < vb ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa.pre[i] !== pb.pre[i]) {
      return pa.pre[i] < pb.pre[i] ? -1 : 1;
    }
  }
  return 0;
}

export function registryUrl(env = process.env) {
  return (env.LLMTOP_REGISTRY || env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");
}

export async function fetchLatestVersion({
  pkgName = "llmtop",
  registry = registryUrl(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const url = `${registry}/${encodeURIComponent(pkgName)}/latest`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`failed to reach npm registry at ${registry}: ${err?.message ?? String(err)}`);
  }
  if (!response.ok) {
    throw new Error(`npm registry returned HTTP ${response.status} for ${url}`);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`invalid JSON response from npm registry at ${url}`);
  }
  if (typeof data?.version !== "string" || !data.version.trim()) {
    throw new Error(`npm registry response at ${url} did not contain a version`);
  }
  return data.version.trim();
}

// Run the installed `llmtop` (the new version after an upgrade); fall back to this checkout's entry when it is not on PATH.
function runInstalled(args, { env = process.env, platform = process.platform, spawn = spawnSync, stdio = "pipe" } = {}) {
  let res = spawn("llmtop", args, { encoding: "utf8", stdio, env, shell: platform === "win32" });
  if (res.error?.code === "ENOENT") {
    res = spawn(process.execPath, [join(ROOT, "bin", "llmtop.mjs"), ...args], { encoding: "utf8", stdio, env });
  }
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error?.message ?? "",
  };
}

// The restart is no place for the statusLine offer: the update runs that step itself.
export function restartInstalledDaemon({ port, env = process.env, ...opts } = {}) {
  return runInstalled(["start", ...(port ? ["--port", String(port)] : [])], { ...opts, env: { ...env, LLMTOP_NO_STATUSLINE_OFFER: "1" } });
}

// The Claude Code statusLine step, run by the newly installed binary. In a terminal it asks (stdio shared);
// otherwise it applies only the step's own flag ("yes" or "no") and prints a hint without command text.
export function setupStatusLineInstalled({ flag, interactive = false, env = process.env, ...opts } = {}) {
  return runInstalled(["setup-statusline", ...(flag ? ["--statusline", flag] : [])], { ...opts, env, stdio: interactive ? "inherit" : "pipe" });
}

// After an upgrade the new binary scans, so the database matches its schema before anything reads it.
// LLMTOP_NO_SYNC keeps that scan on this machine: an update is no request to reach the registered machines.
export function rescanInstalled({ env = process.env, ...opts } = {}) {
  return runInstalled(["scan"], { ...opts, env: { ...env, LLMTOP_NO_SYNC: "1" } });
}

export async function updateCommand({ config, options = {}, out, err = process.stderr, deps = {} }) {
  const current = deps.currentVersion ?? VERSION;
  const env = deps.env ?? process.env;
  const install = (deps.detectInstallMode ?? detectInstallMode)();
  const latest = await (deps.fetchLatestVersion ?? fetchLatestVersion)({ registry: registryUrl(env) });
  const updateAvailable = compareSemver(current, latest) < 0;

  if (options.check) {
    if (options.json) {
      out.write(`${JSON.stringify({
        current,
        latest,
        updateAvailable,
        installMode: install.mode,
        packageManager: install.packageManager,
      }, null, 1)}\n`);
    } else if (updateAvailable) {
      out.write(`update available: llmtop ${current} -> ${latest}\n`);
    } else {
      out.write(`llmtop ${current} is up to date (latest: ${latest})\n`);
    }
    return 0;
  }

  const interactive = deps.isTTY ?? Boolean(process.stdin.isTTY && out.isTTY);
  const statusLineStep = deps.setupStatusLine ?? setupStatusLineInstalled;
  // The Claude Code statusLine step, run by the (new) installed binary; the generic --yes never applies it.
  const runStatusLineStep = () => {
    const step = statusLineStep({ flag: options.statusline, interactive, env });
    if (step.stdout?.trim()) out.write(`${step.stdout.trim()}\n`);
    if (step.stderr?.trim()) err.write(`${step.stderr.trim()}\n`);
    if (!step.ok) err.write(`warning: the Claude Code statusLine step failed: ${step.error || "see the message above; run `llmtop update --statusline yes` to retry"}\n`);
  };

  if (!updateAvailable && !options.force) {
    out.write(`llmtop ${current} is already up to date (latest: ${latest})\n`);
    // The flag (or a terminal) still gets the step: it is how a user applies or declines it without an upgrade.
    // Nothing was installed, so the step runs in this process: an older llmtop on PATH is never asked to run a command it lacks.
    // Without the flag it stays quiet about a statusLine that already runs llmtop.
    if (options.statusline || interactive) {
      try {
        await (deps.setupStatusLineHere ?? ((a) => setupStatusLine({ config, env, home: deps.home, input: deps.input ?? process.stdin, ...a })))({ flag: options.statusline, quiet: !options.statusline, out, err, ...(interactive ? {} : { interactive: false }) });
      } catch (e) {
        err.write(`warning: the Claude Code statusLine step failed: ${e.message}\n`);
      }
    }
    return 0;
  }

  if (!options.force) {
    if (install.mode === "local") {
      err.write(`llmtop is running from a local git checkout (${install.root}); run \`git pull && npm run build\`, or pass --force to install globally\n`);
      return 1;
    }
    if (install.mode === "npx") {
      err.write("llmtop is running via npx; run `npx llmtop@latest` or install globally with `npm install -g llmtop@latest` (pass --force to install globally)\n");
      return 1;
    }
  }

  const findServers = deps.findRunningServers ?? findRunningServers;
  const stopServers = deps.stopRunningServers ?? stopRunningServers;
  const restartDaemon = deps.restartDaemon ?? restartInstalledDaemon;
  const rescan = deps.rescan ?? rescanInstalled;

  const before = findServers(config);
  const daemons = before.servers.filter((s) => s.daemon);
  let restartPort;

  if (daemons.length > 0) {
    restartPort = daemons[0].port;
    const stopped = await stopServers(config);
    if (stopped.failed.length > 0) {
      for (const f of stopped.failed) {
        err.write(`error: could not stop background llmtop serve (pid ${f.pid}) before upgrade: ${f.error}\n`);
      }
      return 1;
    }
    const details = stopped.stopped.map((s) => `pid ${s.pid}`).join(", ");
    out.write(`stopped background llmtop serve before upgrade (${details})\n`);
  }

  const pm = install.packageManager || "npm";
  const res = (deps.runPackageManager ?? runPackageManager)(pm, "install", `llmtop@${latest}`);
  if (!res.ok) {
    err.write(`error: update failed (${res.command}): ${res.error || res.stderr.trim() || `exit code ${res.code}`}\n`);
    if (res.permissionDenied) {
      err.write(`hint: try running \`sudo ${res.command}\`\n`);
    }
    if (daemons.length > 0) {
      const restored = restartDaemon({ port: restartPort, env });
      if (restored.ok) {
        out.write(`${restored.stdout.trim() || "restarted previous background llmtop serve"}\n`);
      } else {
        err.write(`warning: failed to restore background server: ${restored.stderr.trim() || restored.error}; run \`llmtop start\` manually\n`);
      }
    }
    return 1;
  }

  out.write(`updated llmtop ${current} -> ${latest}\n`);
  out.write("scanning the archive…\n");
  const scanned = rescan({ env });
  if (scanned.ok) {
    out.write("scanned the archive\n");
  } else {
    err.write(`warning: updated to ${latest} but scan reported errors: ${scanned.stderr.trim() || scanned.error || "unknown error"}\n`);
  }
  runStatusLineStep();
  if (daemons.length > 0) {
    const restarted = restartDaemon({ port: restartPort, env });
    if (restarted.ok) {
      out.write(`${restarted.stdout.trim() || "restarted background llmtop serve"}\n`);
    } else {
      err.write(`warning: updated to ${latest} but failed to restart background server: ${restarted.stderr.trim() || restarted.error}; run \`llmtop start\` manually\n`);
      return 1;
    }
  } else {
    const { servers } = findServers(config);
    if (servers.length > 0) {
      const details = servers.map((s) => `pid ${s.pid}${s.port ? ` on port ${s.port}` : ""}`).join(", ");
      out.write(`note: llmtop serve is still running (${details}); run \`llmtop stop\` and \`llmtop start\` (or \`llmtop serve\`) to use ${latest}.\n`);
    }
  }
  return 0;
}
