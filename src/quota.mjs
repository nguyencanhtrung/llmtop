// Plan quota (rate-limit windows) per provider, all from this machine. Claude: the statusline JSON that Claude Code
// pipes to `llmtop statusline`. Codex: the newest rate_limits events in its rollouts. agy: `agy --print /usage` (and
// each `providers.agy.roots` entry's `quotaCommand`), run only when the dashboard's Refresh button asks. Nothing here
// talks to a provider's server. Each provider's format is read in src/providers/<name>.mjs; this file keeps the
// snapshots and the commands.
import { storedOriginal } from "./statusline-setup.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./lock.mjs";
import { quotaFromUsage, readUsage } from "./providers/agy.mjs";
import { quotaFromStatusline } from "./providers/claude.mjs";
import { latestQuota } from "./providers/codex.mjs";
import { quotaProvider } from "./providers/quota-shape.mjs";

const file = (config, id) => join(config.data, "quota", `${id}.json`);

export function agyQuotaRoots(config) {
  const roots = config.providers?.agy?.roots;
  if (!Array.isArray(roots)) return [];
  return roots.filter((r) => Array.isArray(r?.quotaCommand) && r.quotaCommand.length > 0);
}

function saveSnapshot(config, p, snapId = p.id) {
  mkdirSync(join(config.data, "quota"), { recursive: true });
  const to = file(config, snapId);
  const tmp = `${to}.${process.pid}.${process.hrtime.bigint()}.tmp`;
  writeFileSync(tmp, JSON.stringify(p));
  renameSync(tmp, to); // atomic: a reader never sees half a file
}

function loadSnapshot(config, id) {
  try {
    return JSON.parse(readFileSync(file(config, id), "utf8"));
  } catch {
    return null;
  }
}

// Several Claude sessions write one snapshot, and a statusline that has been idle re-sends the figures it last saw. Within
// one window the used percent only grows until the reset, and a window with a later reset is a newer one: so per window
// the newer observation wins, whatever the order of arrival. A window the reading does not carry stays as it was. The
// price: after switching accounts, or if the provider lowers a limit, the old figures stay until their window resets
// (delete <data>/quota/claude.json to clear them at once), because a stale reading cannot be told from a real decrease.
// A window cannot reset later than its own length from now: a stored reset beyond that is bad data (a test value, a clock
// error) and must not outrank real readings.
const plausible = (w, now) => w.resetsAt === null || !(w.windowMinutes > 0) || w.resetsAt <= now + w.windowMinutes * 60 + 300;
const LEGACY_KEYS = new Map([[300, "five_hour"], [10080, "seven_day"]]);

function mergeWindow(prev, w, now) {
  if (!prev || prev.resetsAt === null || !plausible(prev, now)) return { win: w, accepted: true };
  if (w.resetsAt === null) {
    // No reset date: it belongs to the known window while that lasts, and the percent only grows in a window.
    if (prev.resetsAt <= now) return { win: w, accepted: true };
    if (w.usedPercent < prev.usedPercent) return { win: prev, accepted: false };
    return { win: { ...w, resetsAt: prev.resetsAt }, accepted: true };
  }
  if (prev.resetsAt > w.resetsAt) return { win: prev, accepted: false }; // an earlier window
  if (prev.resetsAt === w.resetsAt && w.usedPercent < prev.usedPercent) return { win: prev, accepted: false }; // a delayed, lower reading of this window
  return { win: w, accepted: true };
}

export function mergeClaude(old, next, now = Date.now() / 1000) {
  const stored = old?.groups?.[0]?.windows;
  if (!Array.isArray(stored)) return next; // a file of another shape is replaced, not trusted
  // Snapshots written before windows carried `key` are matched by length; unknown keyless lengths are dropped.
  // A snapshot persisted before the fix may hold both a keyless and keyed entry for one window: collapse per key first.
  const byKey = new Map();
  for (const o of stored) {
    if (!o || typeof o !== "object") continue;
    const key = o.key || LEGACY_KEYS.get(o.windowMinutes);
    if (!key) continue;
    const norm = o.key ? o : { ...o, key };
    const prev = byKey.get(key);
    if (prev && !plausible(norm, now)) continue;
    byKey.set(key, mergeWindow(prev, norm, now).win);
  }
  const sent = next.groups[0].windows;
  let accepted = false;
  const windows = sent.map((w) => {
    const r = mergeWindow(byKey.get(w.key), w, now);
    if (r.accepted) accepted = true;
    return r.win;
  });
  const sentKeys = new Set(sent.map((w) => w.key));
  const kept = [...byKey.entries()].filter(([k]) => !sentKeys.has(k)).map(([, v]) => v);
  const all = [...windows, ...kept].sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  return accepted ? { ...next, groups: [{ name: null, windows: all }] } : { ...old, groups: [{ name: null, windows: all }] };
}

// Short statusline text, e.g. "5h 31% · 7d 13%".
export function statuslineText(p, now = Date.now() / 1000) {
  const label = (m) => (m === 300 ? "5h" : m === 10080 ? "7d" : m ? `${m}m` : "limit");
  // a window past its reset has no figure until the next reading
  return p.groups.flatMap((g) => g.windows).map((w) => `${label(w.windowMinutes)} ${w.resetsAt !== null && w.resetsAt <= now ? "reset" : `${Math.round(w.usedPercent)}%`}`).join(" · ");
}

// Run the other statusline command on the same input. Bytes in, bytes out, streamed with no size limit: its output reaches
// the terminal exactly as it wrote it. A failure to run, a nonzero exit or the timeout is reported on stderr; the statusline
// itself still exits 0 so Claude Code keeps working.
function runChained(command, input, out, { timeoutMs = 5000, guard = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "inherit"], detached: true, env: guard ? { ...process.env, LLMTOP_STATUSLINE_CHILD: "1" } : process.env });
    let settled = false;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message) process.stderr.write(`llmtop statusline: ${message}\n`);
      resolve(0);
    };
    const timer = setTimeout(() => {
      // the whole group: a grandchild would keep the pipe open and print late
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      child.stdout.destroy();
      child.stdin.destroy();
      finish(`the chained command timed out after ${timeoutMs / 1000}s`);
    }, timeoutMs);
    child.on("error", (err) => finish(`cannot run the chained command: ${err.message}`));
    child.stdin.on("error", () => {}); // it may exit without reading its input
    child.stdout.on("data", (chunk) => { if (!settled) out.write(chunk); });
    child.on("close", (code, signal) => finish(signal ? `the chained command was stopped by ${signal}` : code ? `the chained command exited with code ${code}` : ""));
    child.stdin.end(input);
  });
}

// `llmtop statusline [--then <command>]`: stdin is Claude Code's JSON. --then runs another statusline command on the same
// input and prints its output unchanged, whatever happens to the snapshot: a statusline must keep working.
export async function statuslineCommand({ config, options, input, out }) {
  let snap = null;
  let next = null;
  try {
    next = quotaFromStatusline(JSON.parse(String(input)));
    // One writer at a time across processes: read, merge and write are one step.
    if (next) snap = await withLock(join(config.data, "quota", "claude.lock"), () => {
      const merged = mergeClaude(loadSnapshot(config, "claude"), next);
      saveSnapshot(config, merged);
      return merged;
    }, { timeout: 200 }); // a statusline must not wait: a busy lock drops this reading, the next one follows
  } catch { /* bad input, a busy lock or an unwritable data folder: print what we can */ }
  // --then (set up by hand) wins; else the original statusLine that the setup step stored in the config.
  // The guard stops an original that runs llmtop again (a wrapper, a full path) from starting itself forever.
  // An explicit --then always runs; the guard only stops the stored original from starting itself again.
  if (options.then !== undefined) return runChained(options.then, input, out);
  const stored = process.env.LLMTOP_STATUSLINE_CHILD ? null : storedOriginal(config)?.command;
  if (stored != null) return runChained(stored, input, out, { guard: true });
  const shown = snap ?? next; // the reading itself when it could not be saved
  out.write(`${shown ? statuslineText(shown) : ""}\n`);
  return 0;
}

export async function refreshAgy(config, { command, account, timeout } = {}) {
  // `code` lets the page word the error in its own language; the message is for logs and the CLI.
  const fail = (message, code, status = 502) => Object.assign(new Error(message), { status, quotaCode: code });
  if (account !== undefined) {
    const root = agyQuotaRoots(config).find((r) => r.key === account);
    if (!root) throw fail("unknown agy account", undefined, 404);
    const [prog, ...args] = root.quotaCommand;
    let json;
    try {
      json = await readUsage({ command: prog, args, timeout });
    } catch (err) {
      // Never include Node's execFile error message here: it embeds the configured command line.
      throw fail(err.code === "ENOENT" ? "agy quota command not found" : "agy quota command failed", err.code === "ENOENT" ? "agy-command-missing" : "agy-failed");
    }
    const p = quotaFromUsage(json);
    if (!p) throw fail("agy quota command reported no limits", "agy-no-limits");
    const entry = { ...p, account: root.key, label: root.label ?? root.path };
    try {
      saveSnapshot(config, entry, `agy-${root.key}`);
    } catch (err) {
      throw fail(`cannot store the agy limits: ${err.message}`, "agy-store");
    }
    return entry;
  }
  let json;
  try {
    json = await readUsage({ command, timeout });
  } catch (err) {
    throw fail(`agy /usage failed: ${err.message}`, err.message === "agy not found" ? "agy-missing" : "agy-failed");
  }
  const p = quotaFromUsage(json);
  if (!p) throw fail("agy /usage reported no limits", "agy-no-limits");
  try {
    saveSnapshot(config, p);
  } catch (err) {
    throw fail(`cannot store the agy limits: ${err.message}`, "agy-store");
  }
  return p;
}

// hint is a code the page words in its own language.
export function readQuota(config) {
  const codexDir = config.providers?.codex?.transcripts;
  let codex = null;
  try {
    codex = codexDir ? latestQuota(codexDir) : null;
  } catch { /* an unreadable rollout folder is "no data" */ }
  const hostAgy = loadSnapshot(config, "agy") ?? quotaProvider("agy", { hint: "agy-refresh" });
  const rootAgy = agyQuotaRoots(config).map((r) => {
    const snap = loadSnapshot(config, `agy-${r.key}`);
    return { ...(snap ?? quotaProvider("agy", { hint: "agy-refresh" })), id: "agy", account: r.key, label: r.label ?? r.path };
  });
  return {
    providers: [
      loadSnapshot(config, "claude") ?? quotaProvider("claude", { hint: "claude-statusline" }),
      codex || quotaProvider("codex", { hint: "codex-none" }),
      hostAgy,
      ...rootAgy,
    ],
  };
}
