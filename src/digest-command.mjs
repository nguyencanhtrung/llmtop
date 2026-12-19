import { join } from "node:path";
import { archiveFileOf, archiveLines } from "./archive.mjs";
import { readDb } from "./db.mjs";
import { withLock } from "./lock.mjs";
import { rootErrorLines, scan } from "./scan.mjs";
import { MAIN_FILE_JOIN, parseLimit, sessionCwds } from "./sessions-command.mjs";
import { window } from "./usage.mjs";
import { zoner } from "./zone.mjs";

const MAX_SESSIONS = 100;
const MAX_MESSAGES = 20;
const MAX_TEXT = 2000;
const MAX_EVENTS = 50;

function textOption(options, key) {
  const value = options[key];
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    throw new Error(`--${key} needs text`);
  }
  return value;
}

function searchQuery(text) {
  // Quote every term independently. Quoted input spans are kept as a single FTS phrase.
  return (text?.match(/"[^"]*"|[^"\s]+/g) ?? [])
    .map((term) => term.replace(/^"|"$/g, "").replaceAll("\0", "").trim())
    .filter(Boolean)
    .map((term) => `"${term}"`)
    .join(" ");
}

function cleanText(text) {
  return text?.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").toWellFormed();
}

function boundedText(text) {
  return text.length <= MAX_TEXT ? text : text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, "");
}

// The index keeps the first copy of a record it sees. show uses the selected main copy.
async function linesInMain(config, files, mainId, records) {
  const copies = new Map();
  for (const { file_id, line } of records) {
    if (!copies.has(file_id)) copies.set(file_id, new Map());
    copies.get(file_id).set(line, null);
  }
  const lineOf = ({ file_id, line }) => file_id === mainId ? line : copies.get(file_id)?.get(line) ?? null;
  if (mainId === null || !copies.size) return lineOf;

  const matches = new Map();
  for (const [fileId, lines] of copies) {
    let remaining = lines.size;
    try {
      for await (const { line, text } of archiveLines(archiveFileOf(config, files.get(fileId)))) {
        if (!lines.has(line)) continue;
        if (!matches.has(text)) matches.set(text, []);
        matches.get(text).push({ lines, line });
        if (--remaining === 0) break;
      }
    } catch {
      // A missing archive still leaves the indexed text and instant available.
    }
  }
  if (!matches.size) return lineOf;

  try {
    for await (const { line, text } of archiveLines(archiveFileOf(config, files.get(mainId)))) {
      for (const ref of matches.get(text) ?? []) {
        // Prefer the original line if it matches. Otherwise keep the first exact match.
        if (ref.line === line || ref.lines.get(ref.line) === null) ref.lines.set(ref.line, line);
      }
    }
  } catch {
    // Unmatched records keep a null line.
  }
  return lineOf;
}

function markdownText(text) {
  return (cleanText(text) ?? "").replace(/\s+/g, " ").replace(/[!-/:-@\[-`{-~]/g, "\\$&");
}

function markdown(data) {
  const lines = ["# Session digest", "",
    `Showing ${data.sessions.length} of ${data.sessions_total} sessions${data.truncated ? " (truncated)" : ""}.`,
    "Session compaction totals include subagents. Counts after each message cover the main conversation.", ""];
  for (const s of data.sessions) {
    lines.push(`## ${markdownText(s.id)}`, "",
      `${markdownText(s.title ?? s.project ?? s.cwd ?? "")}${s.title_truncated ? " (truncated)" : ""}`, "",
      `${markdownText(s.provider)} · ${markdownText(s.source)} · ${s.compactions} compactions`, "");
    if (s.compaction_events_truncated) lines.push(`Showing the latest ${s.compaction_events.length} compactions (truncated).`, "");
    for (const c of s.compaction_events) {
      lines.push(`- ${markdownText(c.ts ?? "Unknown time")}${c.trigger ? ` · ${markdownText(c.trigger)}` : ""}${c.subagent ? " · subagent" : ""}`);
    }
    lines.push("", `### Owner messages (${s.owner_messages.length} of ${s.owner_messages_total}${s.owner_messages_truncated ? ", truncated" : ""})`, "");
    for (const m of s.owner_messages) {
      lines.push(`**${markdownText(m.ts ?? "Unknown time")} · ${m.line === null ? "archive line unavailable" : `line ${m.line}`} · ${m.compactions_after} later compactions**${m.truncated ? " (truncated)" : ""}`, "",
        ...m.text.split("\n").map((line) => `    ${line}`), "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function digestCommand({ config, options, positional, out }) {
  if (positional.length) throw new Error("digest expects options only");
  const limit = Math.min(parseLimit(options.limit), MAX_SESSIONS);
  const { targetCwd, cwdOf } = sessionCwds(textOption(options, "cwd"));
  const project = textOption(options, "project") ?? null;
  const search = textOption(options, "search");
  const query = searchQuery(search);
  const { since, days } = options;
  if (since !== undefined) {
    const date = new Date(`${since}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== since) {
      throw new Error("--since needs a valid YYYY-MM-DD date");
    }
  }
  // usage gives --since precedence over --days. Bound the calculation to dates JS can represent.
  if (!since && days !== undefined && (!Number.isSafeInteger(Number(days)) || Number(days) > 1e8)) {
    throw new Error("--days needs a positive whole number within the supported date range");
  }
  const zone = zoner(config.timeZone);
  const today = zone(new Date().toISOString()).day;
  const range = window({ today }, { since, days });
  const inWindow = (ts) => {
    if (!Number.isFinite(Date.parse(ts))) return false;
    const { day } = zone(ts);
    return day >= range.from && day <= range.to;
  };

  if (!options["no-scan"]) {
    for (const e of rootErrorLines(await scan(config))) process.stderr.write(`${e}\n`);
  }

  const data = await withLock(join(config.data, "write.lock"),
    () => readDigest(config, { limit, targetCwd, cwdOf, project, search, query, range, inWindow }));
  out.write(options.json ? `${JSON.stringify(data, null, 1)}\n` : markdown(data));
  return 0;
}

async function readDigest(config, { limit, targetCwd, cwdOf, project, search, query, range, inWindow }) {
  const sessions = [];
  let total = 0;
  const db = readDb(config.database);
  try {
    db.exec("BEGIN");
    const candidates = db.prepare(`SELECT s.id, s.provider, s.source, s.cwd, s.project, s.project_id,
        s.title, s.first_ts, s.last_ts, f.cwd AS file_cwd, f.id AS main_id
      FROM sessions s ${MAIN_FILE_JOIN}
      WHERE (? IS NULL OR s.project_id = ?)
      ORDER BY julianday(coalesce(s.last_ts, s.first_ts)) DESC, s.id DESC`);
    const compactionsOf = db.prepare(`SELECT c.ts, c.trigger, c.line, c.file_id, c.agent_id, f.kind
      FROM compactions c LEFT JOIN files f ON f.id = c.file_id WHERE c.session_id = ?
      ORDER BY julianday(c.ts), c.line, c.uuid`);
    const files = db.prepare("SELECT source, provider, root, path FROM files WHERE id = ?");
    const messageFilter = `FROM owner_messages o JOIN files f ON f.id = o.file_id
      WHERE o.session_id = ? AND f.kind = 'main'
        ${search === undefined ? "" : "AND EXISTS (SELECT 1 FROM owner_text WHERE rowid = o.rowid AND owner_text MATCH ?)"}`;
    const messagesOf = db.prepare(`SELECT o.ts, o.line, o.text, o.file_id ${messageFilter}
      ORDER BY julianday(o.ts) DESC, o.line DESC, o.rowid DESC`);
    const copiedMessagesOf = db.prepare(`SELECT o.ts, o.line, o.file_id ${messageFilter} AND o.file_id <> ?`);
    for (const { file_cwd, main_id, ...row } of candidates.iterate(project, project)) {
      const cwd = cwdOf({ ...row, file_cwd });
      if (targetCwd !== null && cwd !== targetCwd) continue;
      if (search !== undefined && !query) break;

      const events = compactionsOf.all(row.id);
      if (search === undefined && !events.some((c) => inWindow(c.ts))) continue;
      if (search === undefined && total >= limit) {
        total++;
        continue;
      }

      const main = events.filter((c) => c.agent_id === null && c.kind === "main");
      const lastSub = events.findLast((c) => (c.agent_id !== null || c.kind === "sub") && Number.isFinite(Date.parse(c.ts)));
      const lastSubMs = Date.parse(lastSub?.ts);
      const params = search === undefined ? [row.id] : [row.id, query];
      const copied = total < limit ? copiedMessagesOf.all(...params, main_id) : [];
      const lineOf = await linesInMain(config, files, main_id, [
        ...main.filter((c) => total < limit && c.file_id !== main_id),
        ...copied.filter((m) => search === undefined || inWindow(m.ts)),
      ]);
      const owner_messages = [];
      let messageTotal = 0;
      for (const m of messagesOf.iterate(...params)) {
        if (search !== undefined && !inWindow(m.ts)) continue;
        if (total >= limit) {
          messageTotal = 1;
          break;
        }
        const ms = Date.parse(m.ts);
        let after = 0;
        for (const c of main) {
          const instant = Date.parse(c.ts);
          if (instant > ms) after++;
          else if (instant === ms || !Number.isFinite(instant) || !Number.isFinite(ms)) {
            if (c.file_id === m.file_id) after += Number(c.line > m.line);
            else {
              const eventLine = lineOf(c);
              const messageLine = lineOf(m);
              if (eventLine !== null && messageLine !== null && eventLine > messageLine) after++;
            }
          }
        }
        if (search === undefined && after === 0 && !(lastSubMs > ms)) continue;
        messageTotal++;
        if (owner_messages.length >= MAX_MESSAGES) continue;
        const text = cleanText(m.text) ?? "";
        owner_messages.push({
          ts: m.ts, line: lineOf(m), compactions_after: after,
          text: boundedText(text), truncated: text.length > MAX_TEXT,
        });
      }
      if (search !== undefined && messageTotal === 0) continue;
      total++;
      if (sessions.length >= limit) continue;

      const title = cleanText(row.title);
      sessions.push({
        ...row, cwd, title: title == null ? null : boundedText(title), title_truncated: (title?.length ?? 0) > MAX_TEXT,
        compactions: events.length,
        compaction_events: events.slice(-MAX_EVENTS).map((c) => ({
          ts: c.ts, trigger: c.trigger, subagent: c.agent_id !== null || c.kind === "sub",
        })),
        compaction_events_truncated: events.length > MAX_EVENTS,
        owner_messages: owner_messages.reverse(),
        owner_messages_total: messageTotal,
        owner_messages_truncated: messageTotal > MAX_MESSAGES,
      });
    }
  } finally {
    db.close();
  }

  return { cwd: targetCwd, project, ...range, sessions_total: total, truncated: total > limit, sessions };
}
