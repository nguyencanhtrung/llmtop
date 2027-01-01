import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rootKey } from "./archive.mjs";
import { PROVIDERS } from "./providers/index.mjs";
import { validProjectId } from "./project-identity.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const expand = (path, base) => resolve(base, path.startsWith("~/") || path === "~" ? join(homedir(), path.slice(1)) : path);

export function defaultConfigDir(env = process.env, home = homedir()) {
  const xdgHome = env.XDG_CONFIG_HOME;
  if (xdgHome && isAbsolute(xdgHome)) return join(xdgHome, "llmtop");
  return join(home, ".config", "llmtop");
}

export function defaultConfigPath(env = process.env, home = homedir()) {
  if (env.LLMTOP_CONFIG) return env.LLMTOP_CONFIG;
  const xdg = join(defaultConfigDir(env, home), "config.json");
  const local = join(ROOT, "llmtop.config.json");
  if (!existsSync(xdg) && existsSync(local)) return local;
  return xdg;
}

const MACHINE_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MACHINE_HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const REMOTE_PATH = /^[A-Za-z0-9_.\/~][A-Za-z0-9_.\/~@%+=:,-]*$/;
const CONTROL = /[\x00-\x1f\x7f]/;

// The `machines` key: other machines of the user, read over ssh on an explicit scan (see machines.mjs).
// name: { host, command, archive }. host is an ssh alias or user@host; command starts llmtop there ("llmtop") and
// archive is its archive folder, relative to the remote home unless absolute (llmtop's default data folder).
// host and archive reach ssh and rsync as arguments, so neither may hold whitespace or shell syntax, and no part of
// them (the user or the host name either) may start with "-".
// With `tolerant` an invalid entry does not throw: it is kept as { host, invalid: the error }, never to be synced, so
// that `machine list` shows it and `machine remove` can delete it.
export function normalizeMachines(raw, where, { tolerant = false } = {}) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`machines in ${where} must be an object of name: { host }`);
  return Object.fromEntries(Object.entries(raw).map(([name, m]) => {
    try {
      return [name, normalizeMachine(name, m, where)];
    } catch (err) {
      if (!tolerant) throw err;
      return [name, { host: typeof m?.host === "string" ? m.host : "", invalid: err.message }];
    }
  }));
}

function normalizeMachine(name, m, where) {
  const bad = (what) => new Error(`machine "${name}" in ${where}: ${what}`);
  if (!MACHINE_NAME.test(name)) throw bad("the name must be lowercase letters, digits, dot, underscore or dash, starting with a letter or digit");
  if (name === "local") throw bad('"local" names this machine');
  if (!m || typeof m !== "object" || Array.isArray(m)) throw bad("must be an object with a host");
  const { host, command = "llmtop", archive = ".config/llmtop/data/archive" } = m;
  if (typeof host !== "string" || !MACHINE_HOST.test(host)) throw bad(`host must be an ssh alias or user@host (letters, digits, dot, underscore, dash; neither part starting with a dash), got ${JSON.stringify(host)}`);
  if (typeof command !== "string" || !command.trim() || CONTROL.test(command)) throw bad(`command must be one line of text, got ${JSON.stringify(command)}`);
  if (typeof archive !== "string" || !REMOTE_PATH.test(archive)) throw bad(`archive must be a path without spaces or shell syntax, got ${JSON.stringify(archive)}`);
  return { ...m, host, command, archive };
}

// A provider's extra folders on this machine, `roots`: [{ path, label?, quotaCommand? }], each read like `transcripts`, the first root.
// A label is a value of the machine filter, so it follows the same rules as a machine's name and never repeats one.
function normalizeRoots(raw, name, transcripts, machines, base, where) {
  if (raw === undefined) return [];
  const bad = (what) => new Error(`providers.${name}.roots in ${where}: ${what}`);
  if (!Array.isArray(raw)) throw bad("must be a list of { path, label?, quotaCommand? }");
  const seen = new Set([transcripts]);
  return raw.map((r, i) => {
    if (!r || typeof r !== "object" || typeof r.path !== "string" || !r.path.trim()) throw bad(`entry ${i} needs a path`);
    const { label, quotaCommand } = r;
    if (label !== undefined && (typeof label !== "string" || !MACHINE_NAME.test(label))) throw bad(`label must be lowercase letters, digits, dot, underscore or dash, starting with a letter or digit, got ${JSON.stringify(label)}`);
    if (label === "local") throw bad('"local" names this machine; leave the label out instead');
    if (label !== undefined && Object.hasOwn(machines, label)) throw bad(`label "${label}" is the name of a registered machine`);
    const path = expand(r.path, base);
    if (seen.has(path)) throw bad(`${path} is listed twice`);
    if (quotaCommand !== undefined) {
      if (name !== "agy") throw bad(`quotaCommand for ${path} is supported only on agy roots`);
      if (!Array.isArray(quotaCommand) || quotaCommand.length === 0 || !quotaCommand.every((s) => typeof s === "string") || !quotaCommand[0].trim()) {
        throw bad(`quotaCommand for ${path} must be a non-empty list of strings with a non-blank first item`);
      }
    }
    seen.add(path);
    return { ...r, path, key: rootKey(path) };
  });
}

// Host names the API answers besides localhost (a reverse proxy's): exact names, no scheme, port, path or wildcard.
const ALLOWED_HOST = /^(?:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?|\[[0-9a-f:.]+\])$/i;

function normalizeAllowedHosts(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((h) => typeof h === "string" && ALLOWED_HOST.test(h))) {
    throw new Error(`allowedHosts in ${where} must be a list of host names, each without scheme, port, path or wildcard, got ${JSON.stringify(raw)}`);
  }
  return raw.map((h) => h.toLowerCase());
}

export function normalizeProjectAliases(raw, where = "config") {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`projectAliases in ${where} must be an object mapping raw project IDs to canonical project IDs`);
  }
  const map = Object.create(null);
  for (const [from, to] of Object.entries(raw)) {
    if (!validProjectId(from)) {
      throw new Error(`projectAliases in ${where}: invalid source project ID ${JSON.stringify(from)}; expected git:<host>/<path> or unknown:<machine>:<name> without credentials or wildcards`);
    }
    if (!validProjectId(to)) {
      throw new Error(`projectAliases in ${where}: invalid canonical project ID ${JSON.stringify(to)} for ${JSON.stringify(from)}; expected git:<host>/<path> or unknown:<machine>:<name> without credentials or wildcards`);
    }
    if (from === to) {
      throw new Error(`projectAliases in ${where}: self-mapping ${JSON.stringify(from)} -> ${JSON.stringify(to)} is not allowed`);
    }
    map[from] = to;
  }
  for (const [from, to] of Object.entries(map)) {
    if (Object.hasOwn(map, to)) {
      if (map[to] === from) {
        throw new Error(`projectAliases in ${where}: cycle detected (${JSON.stringify(from)} <-> ${JSON.stringify(to)}); mappings must be one-level`);
      }
      throw new Error(`projectAliases in ${where}: chained mapping (${JSON.stringify(from)} -> ${JSON.stringify(to)} -> ${JSON.stringify(map[to])}) is not allowed; map ${JSON.stringify(from)} directly to its final canonical ID`);
    }
  }
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
}

// Builds the error for a failed config read without quoting the file's contents (a SyntaxError message can include them).
export function configReadError(file, err) {
  if (err instanceof SyntaxError) {
    const pos = err.message.match(/\(line (\d+) column (\d+)\)/);
    return new Error(`cannot read config ${file}: not valid JSON${pos ? ` (line ${pos[1]} column ${pos[2]})` : ""}`);
  }
  return new Error(`cannot read config ${file}: ${err.message}`);
}

function readConfigField(config, field, normalize) {
  if (config?.configPath) {
    if (!existsSync(config.configPath)) return normalize(undefined, config.configPath);
    let raw;
    try {
      raw = JSON.parse(readFileSync(config.configPath, "utf8"));
    } catch (err) {
      throw configReadError(config.configPath, err);
    }
    return normalize(raw?.[field], config.configPath);
  }
  return normalize(config?.[field], "config");
}

export const reloadProjectAliases = (config) => readConfigField(config, "projectAliases", normalizeProjectAliases);

export const reloadMachines = (config) => readConfigField(config, "machines", normalizeMachines);

export const reloadTimeZone = (config) => readConfigField(config, "timeZone", (v) => v ?? Intl.DateTimeFormat().resolvedOptions().timeZone);

export const DEFAULT_AUTO_SCAN = Object.freeze({ enabled: false, intervalSec: 60 });
export const MIN_AUTO_SCAN_SEC = 15;
export const MAX_AUTO_SCAN_SEC = 86400;

export function normalizeAutoScan(raw, where = "config") {
  if (raw === undefined) return { ...DEFAULT_AUTO_SCAN };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`autoScan in ${where} must be an object { enabled, intervalSec }`);
  }
  const enabled = raw.enabled === undefined ? DEFAULT_AUTO_SCAN.enabled : raw.enabled;
  if (typeof enabled !== "boolean") {
    throw new Error(`autoScan.enabled in ${where} must be a boolean`);
  }
  const intervalSec = raw.intervalSec === undefined ? DEFAULT_AUTO_SCAN.intervalSec : raw.intervalSec;
  if (!Number.isInteger(intervalSec) || intervalSec < MIN_AUTO_SCAN_SEC || intervalSec > MAX_AUTO_SCAN_SEC) {
    throw new Error(`autoScan.intervalSec in ${where} must be an integer between ${MIN_AUTO_SCAN_SEC} and ${MAX_AUTO_SCAN_SEC}`);
  }
  return { enabled, intervalSec };
}

// The file a config write lands on: the real file when it exists (links followed), else its real folder plus its name.
// saveConfigKey writes there, and the statusLine lock is keyed on it, so one destination has one lock.
export function canonicalConfigFile(file) {
  const abs = resolve(file);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs; // the folder does not exist yet
    }
  }
}

// Sets one top-level key of the config file (removes it when value is undefined), keeping everything else and the file's mode.
export function saveConfigKey(config, key, value, { private: priv = false } = {}) {
  const file = config?.configPath;
  if (!file) return;
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw configReadError(file, err);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`cannot update ${file}: root must be a JSON object`);
  }
  if (value === undefined) delete raw[key];
  else raw[key] = value;
  const target = canonicalConfigFile(file);
  // The temp file is private from its creation: the config may hold a user's command. `private` also tightens an existing file.
  let mode = existsSync(file) ? statSync(target).mode & 0o777 : 0o600;
  if (priv) mode &= 0o700;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.config.${process.pid}.${process.hrtime.bigint()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx", mode: mode & 0o700 });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function saveAutoScan(config, next) {
  const normalized = normalizeAutoScan(next, "autoScan");
  saveConfigKey(config, "autoScan", normalized);
  return normalized;
}

// Reads the optional config file (~/.config/llmtop/config.json by default; LLMTOP_CONFIG points elsewhere).
// A missing file means all defaults; relative paths resolve against the config's folder. An unknown
// provider name is an error. Keys this module does not know are returned untouched. tolerantMachines keeps invalid
// `machines` entries instead of failing (see normalizeMachines); only the machine command asks for it.
export function loadConfig(path, env = process.env, { tolerantMachines = false } = {}) {
  const file = resolve(path ?? defaultConfigPath(env));
  const base = dirname(file);
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw configReadError(file, err);
  }
  const data = expand(raw.data ?? (env.LLMTOP_DATA || "data"), base);
  const machines = normalizeMachines(raw.machines, file, { tolerant: tolerantMachines });
  const configured = raw.providers ?? Object.fromEntries(Object.keys(PROVIDERS).map((k) => [k, {}]));
  const providers = Object.fromEntries(Object.entries(configured).map(([name, p]) => {
    if (!Object.hasOwn(PROVIDERS, name)) throw new Error(`unknown provider "${name}" in ${file}; known: ${Object.keys(PROVIDERS).join(", ")}`);
    const transcripts = expand(p?.transcripts ?? PROVIDERS[name].defaultPath(env), base);
    return [name, { ...p, transcripts, roots: normalizeRoots(p?.roots, name, transcripts, machines, base, file) }];
  }));
  return {
    ...raw,
    allowedHosts: normalizeAllowedHosts(raw.allowedHosts, file),
    projectAliases: normalizeProjectAliases(raw.projectAliases, file),
    autoScan: normalizeAutoScan(raw.autoScan, file),
    autoScanConfigured: raw.autoScan !== undefined,
    machines,
    remotes: join(data, "remotes"),
    configPath: file,
    root: base,
    providers,
    data,
    archive: join(data, "archive"),
    database: join(data, "usage.db"),
    prices: expand(raw.prices ?? join(ROOT, "prices.md"), base),
    timeZone: raw.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    port: raw.port ?? 4310,
  };
}
