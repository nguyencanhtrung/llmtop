// Plan quota (rate-limit windows) per provider, all from this machine. Claude: the statusline JSON that Claude Code
// pipes to `llmtop statusline`. Codex: the newest rate_limits events in its rollouts. agy: `agy --print /usage`, run
// only when the dashboard's Refresh button asks. Nothing here talks to a provider's server. Each provider's format is
// read in src/providers/<name>.mjs; this file keeps the snapshots and the commands.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./lock.mjs";
import { quotaFromUsage, readUsage } from "./providers/agy.mjs";
import { quotaFromStatusline } from "./providers/claude.mjs";
import { latestQuota } from "./providers/codex.mjs";
import { quotaProvider } from "./providers/quota-shape.mjs";

const file = (config, id) => join(config.data, "quota", `${id}.json`);

function saveSnapshot(config, p) {
  mkdirSync(join(config.data, "quota"), { recursive: true });
  const to = file(config, p.id);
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

export function mergeClaude(old, next, now = Date.now() / 1000) {
  const stored = old?.groups?.[0]?.windows;
  if (!Array.isArray(stored)) return next; // a file of another shape is replaced, not trusted
  const before = stored.filter((o) => o && typeof o === "object");
  const sent = next.groups[0].windows;
  let accepted = false;
  const windows = sent.map((w) => {
    const prev = before.find((o) => o.key === w.key);
    if (!prev || prev.resetsAt === null || !plausible(prev, now)) {
      accepted = true;
      return w;
    }
    if (w.resetsAt === null) {
      // No reset date: it belongs to the known window while that lasts, and the percent only grows in a window.
      if (prev.resetsAt <= now) { accepted = true; return w; }
      if (w.usedPercent < prev.usedPercent) return prev;
      accepted = true;
      return { ...w, resetsAt: prev.resetsAt };
    }
    if (prev.resetsAt > w.resetsAt) return prev; // an earlier window
    if (prev.resetsAt === w.resetsAt && w.usedPercent < prev.usedPercent) return prev; // a delayed, lower reading of this window
    accepted = true;
    return w;
  });
  const kept = before.filter((o) => !sent.some((w) => w.key === o.key));
  const all = [...windows, ...kept].sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  return accepted ? { ...next, groups: [{ name: null, windows: all }] } : { ...old, groups: [{ name: null, windows: all }] };
}

// Short statusline text, e.g. "5h 31% · 7d 13%".
export function statuslineText(p, now = Date.now() / 1000) {
  const label = (m) => (m === 300 ? "5h" : m === 10080 ? "7d" : m ? `${m}m` : "limit");
  // a window past its reset has no figure until the next reading
  return p.groups.flatMap((g) => g.windows).map((w) => `${label(w.windowMinutes)} ${w.resetsAt !== null && w.resetsAt <= now ? "reset" : `${Math.round(w.usedPercent)}%`}`).join(" · ");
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
  if (options.then) {
    // Bytes in, bytes out: the other command's output reaches the terminal exactly as it wrote it.
    const r = spawnSync("sh", ["-c", options.then], { input, timeout: 5000 });
    out.write(r.stdout ?? "");
    return 0;
  }
  const shown = snap ?? next; // the reading itself when it could not be saved
  out.write(`${shown ? statuslineText(shown) : ""}\n`);
  return 0;
}

export async function refreshAgy(config, { command } = {}) {
  // `code` lets the page word the error in its own language; the message is for logs and the CLI.
  const fail = (message, code) => Object.assign(new Error(message), { status: 502, quotaCode: code });
  let json;
  try {
    json = await readUsage({ command });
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
  return {
    providers: [
      loadSnapshot(config, "claude") ?? quotaProvider("claude", { hint: "claude-statusline" }),
      codex || quotaProvider("codex", { hint: "codex-none" }),
      loadSnapshot(config, "agy") ?? quotaProvider("agy", { hint: "agy-refresh" }),
    ],
  };
}
