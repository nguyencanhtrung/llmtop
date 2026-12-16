import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import { canonicalConfigFile, saveConfigKey } from "./config.mjs";
import { withLock } from "./lock.mjs";

// Claude Code's statusLine in settings.json is the one file outside llmtop's own folders that llmtop edits, and only here.
// The user's original statusLine object is kept verbatim in llmtop's config (key claudeStatusLine); settings.json holds
// only OURS, and `llmtop statusline` runs the stored original itself, so no command text is ever spliced into a shell string.
export const OURS = Object.freeze({ type: "command", command: "llmtop statusline" });
const KEY = "claudeStatusLine";

class SetupError extends Error {}

const insideTemp = (dir) => {
  const roots = [tmpdir()];
  try { roots.push(realpathSync(tmpdir())); } catch { /* keep the plain one */ }
  const d = resolve(dir);
  return roots.some((r) => d === r || d.startsWith(r + sep));
};

// With LLMTOP_TEST set (the test runner does), a Claude folder outside the temp folder is a bug in the test: fail loudly.
export function claudeDir(env = process.env, home = homedir()) {
  const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  if (env.LLMTOP_TEST && !insideTemp(dir)) throw new Error(`LLMTOP_TEST is set: refusing to use the Claude config folder ${dir}; isolate HOME and CLAUDE_CONFIG_DIR`);
  return dir;
}

export const isCommandShape = (o) => Boolean(o) && typeof o === "object" && !Array.isArray(o) && o.type === "command" && typeof o.command === "string";

// The stored state, or undefined when it is missing or malformed.
export function normalizeState(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.state === "declined") return { state: "declined" };
  if (raw.state === "installed" && typeof raw.settings === "string" && typeof raw.target === "string" && isCommandShape(raw.installed)
    && (raw.original === null || (raw.original && typeof raw.original === "object" && !Array.isArray(raw.original)))) {
    return { state: "installed", original: raw.original, installed: raw.installed, settings: raw.settings, target: raw.target, backup: typeof raw.backup === "string" ? raw.backup : null, created: raw.created === true };
  }
  return undefined;
}

// Read the state straight from the config file, whatever else in it is invalid (lenient commands load no more than this).
export function readStatusLineState(configPath) {
  try {
    return normalizeState(JSON.parse(readFileSync(configPath, "utf8"))[KEY]);
  } catch {
    return undefined;
  }
}

// The original `llmtop statusline` should run, or null.
export function storedOriginal(config) {
  const s = normalizeState(config?.[KEY]);
  return s?.state === "installed" && isCommandShape(s.original) ? s.original : null;
}

// Read settings.json and validate it. `target` is the canonical file (every link and folder link resolved), so a link
// retargeted later is a different target. A later write must find all of it unchanged.
function inspect(path) {
  let link = null;
  try {
    link = lstatSync(path);
  } catch (err) {
    if (err.code !== "ENOENT") throw new SetupError(`cannot read ${path}: ${err.code}`);
  }
  if (!link) {
    try {
      return { path, target: join(realpathSync(dirname(path)), basename(path)), raw: null, mode: null, json: {} };
    } catch (err) {
      throw new SetupError(`cannot resolve the folder of ${path}: ${err.code}`);
    }
  }
  let target;
  try {
    target = realpathSync(path);
  } catch (err) {
    throw new SetupError(`${path} is a dangling or looping link (${err.code}); not touching it`);
  }
  const st = statSync(target);
  if (!st.isFile()) throw new SetupError(`${path} does not point at a regular file; not touching it`);
  const raw = readFileSync(target, "utf8");
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    // never the parser's message: it can quote the file, and the file can hold a command
    throw new SetupError(`${path} is not valid JSON; not touching it`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new SetupError(`${path} is not a JSON object; not touching it`);
  return { path, target, raw, mode: st.mode & 0o777, json };
}

const sameFile = (a, b) => a.target === b.target && a.raw === b.raw && a.mode === b.mode;

// Private backup of the exact bytes, created exclusively next to the real file; returns its path.
function writeBackup(snap, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  for (let i = 0; i < 100; i++) {
    const file = join(dirname(snap.target), `${basename(snap.target)}.llmtop-backup-${stamp}${i ? `-${i}` : ""}`);
    let fd;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (err) {
      if (err.code === "EEXIST") continue;
      throw new SetupError(`cannot create a backup of ${snap.path}: ${err.code}`);
    }
    try {
      writeFileSync(fd, snap.raw); // writes it all, however many calls that takes
    } catch (err) {
      rmSync(file, { force: true });
      throw new SetupError(`cannot write a backup of ${snap.path}: ${err.code}`);
    } finally {
      closeSync(fd);
    }
    return file;
  }
  throw new SetupError(`cannot create a backup of ${snap.path}: too many existing backups`);
}

// Replace the file atomically: temp file in the same folder, then rename onto the canonical target (a link stays).
// A file that does not exist yet is created exclusively. `snap` is what was validated; it is checked again just before.
function replaceFile(snap, json) {
  const now = inspect(snap.path);
  if (!sameFile(snap, now)) throw new SetupError(`${snap.path} (or where it points) changed while llmtop was working; nothing was written`);
  const text = `${JSON.stringify(json, null, 2)}\n`;
  const mode = snap.mode ?? 0o600;
  const tmp = join(dirname(snap.target), `.${basename(snap.target)}.${process.pid}.${process.hrtime.bigint()}.tmp`);
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: mode & 0o700 });
    chmodSync(tmp, mode);
    if (snap.raw === null) linkSync(tmp, snap.target); // fails if the file appeared meanwhile
    else renameSync(tmp, snap.target);
  } catch (err) {
    throw new SetupError(err.code === "EEXIST" ? `${snap.path} appeared while llmtop was working; nothing was written` : `cannot write ${snap.path}: ${err.code}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const describe = (o) => (o === undefined ? "(none)" : isCommandShape(o) ? o.command : JSON.stringify(o));

function makeAsk(input, out, ask) {
  if (ask) return { ask, close() {} };
  let rl = null;
  return {
    ask: (text) => {
      rl ??= createInterface({ input, output: out });
      return Promise.race([rl.question(text).catch(() => ""), new Promise((resolve) => rl.once("close", () => resolve("")))]);
    },
    close: () => rl?.close(),
  };
}

const done = (status, extra = {}) => ({ status, ...extra });
// One lock per config destination (canonical, as saveConfigKey resolves it), whatever data folder or link a process came through.
const lockPath = (dest) => `${dest}.statusline.lock`;

// The config destination is resolved once per operation. Every read and write of the operation goes to `dest`;
// `still()` is checked before each write, so an operation never writes through a link that was retargeted meanwhile.
function bindConfig(config) {
  const dest = canonicalConfigFile(config.configPath);
  return {
    dest,
    bound: { ...config, configPath: dest },
    still() {
      if (canonicalConfigFile(config.configPath) !== dest) throw new SetupError(`the llmtop config ${config.configPath} now points elsewhere; nothing was written`);
    },
  };
}
const BUSY = "another llmtop is changing the statusLine; try again in a moment";

function locked(dest, err, run, note = "") {
  return withLock(lockPath(dest), run, { timeout: 30_000 }).catch((e) => {
    if (e instanceof SetupError) {
      err.write(`llmtop statusLine setup aborted: ${e.message}${note}\n`);
      return done("aborted");
    }
    if (/timed out waiting for llmtop lock/.test(e.message)) {
      err.write(`llmtop statusLine setup aborted: ${BUSY}${note}\n`);
      return done("aborted");
    }
    throw e;
  });
}

// Offer, or with flag "yes"/"no" apply, the statusLine change. Returns { status }:
// no-folder, declined, already, other-shape, skipped (no terminal, no flag), aborted, applied.
// `interactive: false` forces the no-terminal path; without it a terminal on both input and output (or an injected ask) is required.
export async function setupStatusLine({ config, env = process.env, home = homedir(), input = process.stdin, out = process.stdout, err = process.stderr, ask, flag, interactive: interactiveOpt, quiet = false, now = Date.now() } = {}) {
  const dir = claudeDir(env, home);
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch { /* no folder */ }
  if (!isDir) return done("no-folder");

  const known = normalizeState(config[KEY]);
  if (known?.state === "installed") return done("already");
  if (known?.state === "declined" && flag !== "yes") return done("declined");
  const tty = Boolean(input?.isTTY) && Boolean(out?.isTTY);
  const interactive = flag === "yes" || flag === "no" ? false : interactiveOpt === false ? false : Boolean(ask) || tty;
  if (!interactive && flag === undefined) {
    out.write("llmtop can show Claude plan limits by pointing Claude Code's statusLine at llmtop. Nothing was changed. Run `llmtop start --statusline yes` (or `llmtop update --statusline yes`) to apply it, `--statusline no` to decline for good, or run `llmtop start` in a terminal to review it first.\n");
    return done("skipped");
  }

  const path = join(dir, "settings.json");
  // Create the config folder first so its canonical path is the same before and after (a symlinked ancestor resolves only once it exists).
  mkdirSync(dirname(resolve(config.configPath)), { recursive: true, mode: 0o700 });
  const cfg = bindConfig(config);
  return locked(cfg.dest, err, async () => {
    if (flag === "no") {
      const latest = readStatusLineState(cfg.dest);
      if (latest?.state === "installed") return done("already");
      cfg.still();
      saveConfigKey(cfg.bound, KEY, { state: "declined" });
      out.write("llmtop will not change Claude Code's statusLine and will not ask again.\n");
      return done("declined");
    }
    // Another process may have decided while this one waited for the lock.
    const state = readStatusLineState(cfg.dest);
    if (state?.state === "installed") return done("already");
    if (state?.state === "declined" && flag !== "yes") return done("declined");

    const snap = inspect(path);
    const current = snap.json.statusLine;
    if (isCommandShape(current) && /^\s*llmtop\s+statusline(\s|$)/.test(current.command)) {
      if (!quiet) out.write("Claude Code's statusLine already runs llmtop statusline; nothing to do.\n");
      return done("already");
    }
    if (current !== undefined && !isCommandShape(current)) {
      out.write("Claude Code's statusLine is not a command; llmtop left it alone.\n");
      return done("other-shape");
    }
    if (interactive) {
      const prompt = makeAsk(input, out, ask);
      let answer;
      try {
        out.write(`Show Claude plan limits in the Quota tab by pointing Claude Code's statusLine at llmtop (${path}):\n  ${describe(current)} -> llmtop statusline\n`);
        if (current !== undefined) out.write("Your command keeps running: llmtop stores it unchanged and runs it itself. A private backup of the file is saved; `llmtop uninstall` restores it.\n");
        answer = (await prompt.ask("Change it? [y/N]: ")).trim();
      } finally {
        prompt.close();
      }
      if (!/^y(?:es)?$/i.test(answer)) {
        if (/^n(?:o)?$/i.test(answer)) {
          cfg.still();
          saveConfigKey(cfg.bound, KEY, { state: "declined" });
          out.write("Left unchanged; llmtop will not ask again.\n");
        } else {
          out.write("Left unchanged.\n");
        }
        return done("declined");
      }
    }
    // Everything is re-read here, whole path included: the prompt may have been open for minutes.
    const fresh = inspect(path);
    if (!sameFile(snap, fresh)) throw new SetupError(`${path} (or where it points) changed while the question was open; nothing was written`);
    cfg.still(); // before the backup: an aborted run leaves nothing behind
    const backup = snap.raw === null ? null : writeBackup(snap, now);
    const original = current === undefined ? null : current;
    const installed = { state: "installed", original, installed: { ...OURS }, settings: path, target: snap.target, backup, created: snap.raw === null };
    cfg.still();
    saveConfigKey(cfg.bound, KEY, installed, { private: true });
    try {
      replaceFile(snap, { ...snap.json, statusLine: { ...OURS } });
    } catch (e) {
      saveConfigKey(cfg.bound, KEY, undefined); // this process wrote the state, at its own destination, under the lock
      throw e;
    }
    config[KEY] = installed;
    out.write(`Claude Code's statusLine now runs llmtop statusline${backup ? `; backup: ${backup}` : ""}.\n`);
    return done("applied", { backup });
  });
}

// Undo setupStatusLine when settings.json still holds exactly what llmtop wrote, at the place llmtop wrote it.
// Returns { status }: none, restored, drifted, error (reported on err; aborted when the lock was not obtained).
export async function restoreStatusLine({ config, out = process.stdout, err = process.stderr, now = Date.now() } = {}) {
  const cfg = bindConfig(config);
  const stored = normalizeState(config?.[KEY]) ?? readStatusLineState(cfg.dest);
  if (stored?.state !== "installed") return done("none");
  if (process.env.LLMTOP_TEST && !insideTemp(stored.settings)) throw new Error(`LLMTOP_TEST is set: refusing to touch ${stored.settings}`);
  return locked(cfg.dest, err, async () => {
    const state = readStatusLineState(cfg.dest);
    if (state?.state !== "installed") return done("none");
    const backupNote = state.backup ? ` Your original file is saved at ${state.backup}.` : "";
    try {
      const snap = inspect(state.settings);
      if (snap.target !== state.target) {
        out.write(`Left ${state.settings} alone: it now points at a different file than the one llmtop changed.${backupNote}\n`);
        return done("drifted");
      }
      if (!isDeepStrictEqual(snap.json.statusLine, state.installed)) {
        out.write(`Left ${state.settings} alone: its statusLine changed since llmtop set it up and no longer matches.${backupNote}\n`);
        return done("drifted");
      }
      const json = { ...snap.json };
      if (state.original === null) delete json.statusLine;
      else json.statusLine = state.original;
      cfg.still();
      if (state.created && Object.keys(json).length === 0) {
        // llmtop created this file and it holds only what llmtop wrote: remove it rather than leave `{}`
        if (!sameFile(snap, inspect(snap.path))) throw new SetupError(`${snap.path} changed while llmtop was working; nothing was removed`);
        rmSync(snap.target);
      } else {
        writeBackup(snap, now);
        replaceFile(snap, json);
      }
      saveConfigKey(cfg.bound, KEY, undefined);
      delete config[KEY];
      out.write(`Restored Claude Code's original statusLine in ${state.settings}.\n`);
      return done("restored");
    } catch (e) {
      if (!(e instanceof SetupError)) throw e;
      err.write(`could not restore Claude Code's statusLine: ${e.message}.${backupNote}\n`);
      return done("error");
    }
  }, stored.backup ? ` Your original file is saved at ${stored.backup}.` : "");
}
