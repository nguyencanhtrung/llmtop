// Everything that knows the Antigravity CLI format under ~/.gemini/antigravity-cli:
// brain/<id>/.system_generated/logs/transcript.jsonl and conversation_summaries.db.
// input_tokens in PLANNER_RESPONSE excludes cache_read_tokens; effort is encoded as a model suffix.
import { execFile } from "node:child_process";
import { num, quotaProvider } from "./quota-shape.mjs";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readRegular } from "../archive.mjs";
import { createPathTracker, extractCommandDirs } from "../paths.mjs";
import { zoner } from "../zone.mjs";

export const defaultPath = () => "~/.gemini/antigravity-cli";
export const label = "Antigravity";

/** Strip Antigravity XML prompt wrappers (<USER_REQUEST>, <ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>). */
export function unwrapAgyUserInput(text) {
  if (typeof text !== "string") return "";
  const req = text.match(/<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/);
  if (req) return req[1].trim();
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const list = (p) => (isDir(p) ? readdirSync(p, { withFileTypes: true }) : []);

export function describe(rel) {
  const parts = rel.split(sep);
  if (parts.length === 5 && parts[0] === "brain" && parts[2] === ".system_generated" && parts[3] === "logs" && parts[4] === "transcript.jsonl") {
    return { rel, kind: "main", slug: parts[1], sessionId: parts[1], agentId: null };
  }
  return null;
}

export function listHost(root) {
  const transcripts = [];
  const brain = join(root, "brain");
  for (const e of list(brain)) {
    if (!e.isDirectory()) continue;
    const rel = join("brain", e.name, ".system_generated", "logs", "transcript.jsonl");
    if (isFile(join(root, rel))) {
      const d = describe(rel);
      if (d) transcripts.push(d);
    }
  }
  return { transcripts, others: [] };
}

function uriToPath(raw) {
  if (!raw) return null;
  let first = raw;
  if (raw.startsWith("[")) {
    try {
      const arr = JSON.parse(raw);
      first = Array.isArray(arr) ? arr[0] : null;
    } catch {
      return null;
    }
  }
  if (typeof first !== "string" || !first) return null;
  if (first.startsWith("file://")) {
    try {
      return fileURLToPath(first);
    } catch {
      return null;
    }
  }
  return first;
}

// Copies a live SQLite database with its WAL to a private temp folder and reads it there: even a read-only open of a
// WAL database creates its -wal and -shm files, and nothing is ever written in a transcripts folder. Returns null when
// the files changed during the copy; the next scan reads them.
function readCopy(dbPath, read) {
  const files = [`${dbPath}-wal`, dbPath];
  const stamp = () => JSON.stringify(files.map((f) => { const s = statSync(f, { throwIfNoEntry: false }); return s ? [s.size, s.mtimeMs] : null; }));
  const dir = mkdtempSync(join(tmpdir(), "llmtop-agy-"));
  let db;
  try {
    const before = stamp();
    const copy = join(dir, "copy.db");
    if (existsSync(files[0])) copyFileSync(files[0], `${copy}-wal`);
    copyFileSync(dbPath, copy);
    if (stamp() !== before) return null;
    db = new DatabaseSync(copy);
    return read(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

// Snapshot conversation metadata from conversation_summaries.db into summaries.json in the root's archive folder.
export function syncMeta(root, archiveDir) {
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return 0;
  const outPath = join(archiveDir, "summaries.json");
  let merged = {};
  if (existsSync(outPath)) {
    try {
      merged = JSON.parse(readFileSync(outPath, "utf8"));
    } catch {
      merged = {};
    }
  }
  try {
    const found = readCopy(dbPath, (db) => {
      const rows = db.prepare("SELECT conversation_id, title, workspace_uris, parent_conversation_id, agent_name FROM conversation_summaries").all();
      const parents = new Map();
      try {
        for (const r of db.prepare("SELECT conversation_id, parent_id FROM conversation_parents").all()) parents.set(r.conversation_id, r.parent_id);
      } catch { /* optional table */ }
      return { rows, parents };
    });
    if (!found) return 0;
    const { rows, parents } = found;
    for (const r of rows) {
      const cwd = uriToPath(r.workspace_uris);
      const parentId = r.parent_conversation_id || parents.get(r.conversation_id) || "";
      merged[r.conversation_id] = {
        ...(r.title ? { title: r.title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(parentId ? { parentId } : {}),
        ...(r.agent_name ? { agentName: r.agent_name } : {}),
      };
    }
  } catch {
    return 0;
  }
  if (!Object.keys(merged).length) return 0;
  const next = JSON.stringify(merged, null, 1) + "\n";
  const prev = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
  if (next === prev) return 0;
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(outPath, next);
  return 1;
}

const EFFORT_RE = /^(.*)-(low|medium|high|xhigh|max)$/;
export function splitModelEffort(raw) {
  if (!raw) return { model: "unknown", effort: null };
  const m = raw.match(EFFORT_RE);
  return m ? { model: m[1], effort: m[2] } : { model: raw, effort: null };
}

export function familyOf(model) {
  const base = splitModelEffort(model.replace(/\[.*\]$/, "")).model;
  const m = base.match(/^gemini-[\d.]+-([a-z][a-z0-9-]*)$/i);
  return m ? `gemini-${m[1].toLowerCase()}` : base;
}

const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : w);
export function displayModel(family) {
  const v = family.match(/^gemini-[\d.]+-(.+)$/i);
  if (v) return `Gemini ${v[1].split("-").map(cap).join(" ")}`;
  const m = family.match(/^gemini-(.+)$/i);
  if (m) return `Gemini ${m[1].split("-").map(cap).join(" ")}`;
  return family;
}

function unquote(v) {
  if (typeof v !== "string") return "";
  if (v.startsWith('"')) {
    try {
      const p = JSON.parse(v);
      if (typeof p === "string") return p;
    } catch { /* raw string */ }
  }
  return v;
}

const lineCount = (s) => (s ? s.replace(/\n$/, "").split("\n").length : 0);
function diffPair(target, replacement) {
  if (!target && !replacement) return { added: 0, removed: 0 };
  if (!target) return { added: lineCount(replacement), removed: 0 };
  if (!replacement) return { added: 0, removed: lineCount(target) };
  const a = target.replace(/\n$/, "").split("\n");
  const b = replacement.replace(/\n$/, "").split("\n");
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let sa = a.length;
  let sb = b.length;
  while (sa > p && sb > p && a[sa - 1] === b[sb - 1]) {
    sa--;
    sb--;
  }
  return { added: sb - p, removed: sa - p };
}

function diffLineCounts(name, args) {
  if (!args || typeof args !== "object") return { added: 0, removed: 0 };
  if (name === "edit_file" || name === "replace_file_content") {
    return diffPair(unquote(args.Target ?? args.TargetContent ?? ""), unquote(args.Replacement ?? args.ReplacementContent ?? ""));
  }
  if (name === "multi_replace_file_content") {
    let chunks = args.ReplacementChunks;
    if (typeof chunks === "string") {
      try { chunks = JSON.parse(chunks); } catch { chunks = null; }
    }
    if (!Array.isArray(chunks)) return { added: 0, removed: 0 };
    let added = 0;
    let removed = 0;
    for (const c of chunks) {
      const d = diffPair(String(c?.TargetContent ?? ""), String(c?.ReplacementContent ?? ""));
      added += d.added;
      removed += d.removed;
    }
    return { added, removed };
  }
  if (name === "write_file" || name === "write_to_file") {
    return { added: lineCount(unquote(args.Content ?? args.CodeContent ?? "")), removed: 0 };
  }
  return { added: 0, removed: 0 };
}

const SKILL_PATH_RE = /([^\s"'`<>()\\]*?skills\/([a-z0-9][a-z0-9._-]{0,63})\/SKILL\.md)\b/i;
const SLASH_CMD_RE = /^\/([a-z0-9][a-z0-9_-]{0,63})(?=\s|$)/i;
function skillSourceOf(path) {
  if (/\/builtin\/skills\//i.test(path)) return "builtin";
  if (/^~\/|\/(?:home|Users)\/[^/]+\/\.(?:agents|codex|claude|gemini)\//i.test(path)) return "personal";
  return "project";
}

function isGenericError(rec) {
  if (rec.error) return true;
  if (rec.status === "ERROR" || rec.status === "FAILED") return true;
  if (typeof rec.content === "string") {
    if (/Command exited with code [1-9]\d*|Encountered error in tool execution/i.test(rec.content)) return true;
  }
  return false;
}

export function createIngester(db, timeZone) {
  const zone = zoner(timeZone);
  const q = {
    record: db.prepare("INSERT OR IGNORE INTO records(uuid, file_id, line, type, ts) VALUES (?, ?, ?, ?, ?)"),
    compaction: db.prepare("INSERT OR IGNORE INTO compactions(uuid, file_id, line, session_id, agent_id, ts) VALUES (?, ?, ?, ?, ?, ?)"),
    request: db.prepare(`INSERT OR IGNORE INTO requests(message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family,
      effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    lastModel: db.prepare("SELECT model, effort FROM requests WHERE message_id >= ? AND message_id < ? AND line < ? ORDER BY line DESC LIMIT 1"),
    owner: db.prepare("INSERT OR IGNORE INTO owner_messages(uuid, file_id, line, session_id, ts, kind, text) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    call: db.prepare("INSERT OR IGNORE INTO tool_calls(id, file_id, line, session_id, agent_id, ts, name, model, is_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)"),
    callErr: db.prepare("UPDATE tool_calls SET is_error = 1 WHERE id = ?"),
    skill: db.prepare("INSERT OR IGNORE INTO skills(id, file_id, line, session_id, ts, name, via, source, is_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)"),
    skillErr: db.prepare("UPDATE skills SET is_error = 1 WHERE id = ?"),
    getStats: db.prepare("SELECT api_ms, tool_ms, lines_added, lines_removed, target_paths, parser_state FROM file_meta WHERE file_id = ?"),
    upsertStats: db.prepare(`INSERT INTO file_meta(file_id, api_ms, tool_ms, lines_added, lines_removed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET api_ms = excluded.api_ms, tool_ms = excluded.tool_ms,
        lines_added = excluded.lines_added, lines_removed = excluded.lines_removed`),
    upsertTargetPaths: db.prepare(`INSERT INTO file_meta(file_id, target_paths) VALUES (?, ?)
      ON CONFLICT(file_id) DO UPDATE SET target_paths = excluded.target_paths`),
    upsertParserState: db.prepare(`INSERT INTO file_meta(file_id, parser_state) VALUES (?, ?)
      ON CONFLICT(file_id) DO UPDATE SET parser_state = excluded.parser_state`),
  };
  const stateByFile = new Map();
  const AGY_WRITE_TOOLS = new Set(["edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file"]);
  const AGY_READ_TOOLS = new Set(["read_file", "view_file", "grep_search", "find_by_name", "list_dir", "run_command"]);

  function ingestLine(file, line, text) {
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      return { added: 0 };
    }
    if (!rec || typeof rec !== "object") return { added: 0 };
    let st = stateByFile.get(file.id);
    if (!st) {
      const prevStats = file.lines > 0 ? q.getStats.get(file.id) : null;
      let ps;
      if (prevStats?.parser_state) {
        try {
          ps = JSON.parse(prevStats.parser_state)?.agy;
        } catch { /* ignore malformed parser_state */ }
      }
      const calls = ps?.lastCalls;
      const model = ps?.lastModel;
      st = {
        lastType: typeof ps?.lastType === "string" ? ps.lastType : null,
        lastTsMs: Number.isFinite(ps?.lastTsMs) ? ps.lastTsMs : null,
        lastCalls: Array.isArray(calls) && calls.every((c) => typeof c?.id === "string" &&
          Array.isArray(c.skillIds) && c.skillIds.every((id) => typeof id === "string")) ? calls : [],
        lastModel: typeof model?.model === "string" &&
          (model.effort === null || typeof model.effort === "string") ? model : null,
        apiMs: prevStats?.api_ms ?? 0, toolMs: prevStats?.tool_ms ?? 0,
        linesAdded: prevStats?.lines_added ?? 0, linesRemoved: prevStats?.lines_removed ?? 0,
        paths: createPathTracker(prevStats?.target_paths ?? null),
        statsDirty: false, pathsDirty: false,
      };
      stateByFile.set(file.id, st);
    }
    const ownId = file.agent_id ?? file.session_id;
    const session = file.session_id;
    const agent = file.agent_id;
    const isSub = file.kind === "sub" ? 1 : 0;
    const step = rec.step_index ?? line;
    const ts = rec.created_at ?? null;
    const parsedTs = ts ? Date.parse(ts) : NaN;
    const tsMs = Number.isFinite(parsedTs) ? parsedTs : null;
    const uuid = `agy:${ownId}:${step}`;
    let added = 0;

    // A CHECKPOINT is stamped when its call starts, with the record before it: the call runs until the next response.
    if (tsMs !== null && st.lastTsMs !== null) {
      const dt = tsMs - st.lastTsMs;
      if (dt > 0 && dt < 600_000) {
        if (rec.type === "PLANNER_RESPONSE" && (st.lastType === "USER_INPUT" || st.lastType === "GENERIC" || st.lastType === "SYSTEM_MESSAGE" || st.lastType === "CHECKPOINT")) {
          st.apiMs += Math.round(dt);
          st.statsDirty = true;
        } else if (rec.type === "GENERIC" && st.lastType === "PLANNER_RESPONSE") {
          st.toolMs += Math.round(dt);
          st.statsDirty = true;
        }
      }
    }

    if (rec.type === "PLANNER_RESPONSE" || rec.type === "CHECKPOINT") {
      // A CHECKPOINT carries the tokens of the call that wrote a compaction's summary but no model: it takes that of the
      // response before it. If this copy has no model yet, look up stored requests from whichever copy was read first
      // (";" follows ":", which bounds the conversation's ids).
      const { model, effort } = rec.type === "CHECKPOINT" && !rec.model
        ? st.lastModel ?? q.lastModel.get(`agy:${ownId}:`, `agy:${ownId};`, line) ?? splitModelEffort("unknown")
        : splitModelEffort(rec.model ?? "unknown");
      if (rec.model) st.lastModel = { model, effort };
      const input = rec.input_tokens ?? 0;
      const cacheRead = rec.cache_read_tokens ?? 0;
      const output = rec.output_tokens ?? 0;
      if ((input > 0 || output > 0 || cacheRead > 0) && ts) {
        const { day, hour } = zone(ts);
        q.record.run(uuid, file.id, line, rec.type, ts);
        q.request.run(uuid, file.id, line, session, agent, ts, day, hour, model, familyOf(model), effort, isSub,
          input, output, 0, cacheRead, 0, null);
        added = 1;
      }
      const calls = [];
      for (const [idx, tc] of (Array.isArray(rec.tool_calls) ? rec.tool_calls : []).entries()) {
        if (!tc?.name) continue;
        const id = `${uuid}:${idx}`;
        q.call.run(id, file.id, line, session, agent, ts, tc.name, model);
        const diff = diffLineCounts(tc.name, tc.args);
        if (diff.added || diff.removed) {
          st.linesAdded += diff.added;
          st.linesRemoved += diff.removed;
          st.statsDirty = true;
        }
        if (tc.args && typeof tc.args === "object") {
          if (AGY_WRITE_TOOLS.has(tc.name)) {
            for (const k of ["Path", "TargetFile", "AbsolutePath"]) {
              const val = unquote(tc.args[k]);
              if (val && st.paths.add(val, { isFile: true, write: true })) st.pathsDirty = true;
            }
          } else if (AGY_READ_TOOLS.has(tc.name)) {
            for (const k of ["Path", "AbsolutePath"]) {
              const val = unquote(tc.args[k]);
              if (val && st.paths.add(val, { isFile: true, write: false })) st.pathsDirty = true;
            }
            for (const k of ["SearchPath", "DirectoryPath", "Cwd"]) {
              const val = unquote(tc.args[k]);
              if (val && st.paths.add(val, { isFile: false, write: false })) st.pathsDirty = true;
            }
            if (tc.name === "run_command" && tc.args.CommandLine) {
              const cmd = unquote(tc.args.CommandLine);
              const cmdCwd = unquote(tc.args.Cwd) || null;
              for (const dir of extractCommandDirs(cmd, cmdCwd)) {
                if (st.paths.add(dir, { write: false })) st.pathsDirty = true;
              }
            }
          }
        }
        const skillIds = [];
        if (tc.args && typeof tc.args === "object") {
          for (const val of Object.values(tc.args)) {
            const m = unquote(val).match(SKILL_PATH_RE);
            if (m) {
              const skName = m[2].toLowerCase();
              const skId = `${id}:skill:${skName}`;
              q.skill.run(skId, file.id, line, session, ts, skName, "agent", skillSourceOf(m[1]));
              skillIds.push(skId);
              break;
            }
          }
        }
        calls.push({ id, skillIds });
        added = 1;
      }
      if (calls.length) st.lastCalls = calls;
    }
    if (rec.type === "CHECKPOINT" && rec.source === "SYSTEM" && rec.status === "DONE" &&
        ts && typeof rec.content === "string" && rec.content.startsWith("# Resuming from a compaction")) {
      const id = `${uuid}:compaction`;
      q.record.run(id, file.id, line, rec.type, ts);
      added = q.compaction.run(id, file.id, line, session, agent, ts).changes || added;
    } else if (rec.type === "USER_INPUT") {
      const body = typeof rec.content === "string" ? unwrapAgyUserInput(rec.content) : "";
      if ((!rec.source || rec.source === "USER_EXPLICIT") && body) {
        q.record.run(uuid, file.id, line, rec.type, ts);
        q.owner.run(uuid, file.id, line, session, ts, "typed", body);
        const cmd = body.match(SLASH_CMD_RE);
        if (cmd) q.skill.run(`${uuid}:cmd:${cmd[1].toLowerCase()}`, file.id, line, session, ts, cmd[1].toLowerCase(), "command", null);
        added = 1;
      }
    } else if (rec.type === "GENERIC" && isGenericError(rec)) {
      const last = st.lastCalls[st.lastCalls.length - 1];
      if (last) {
        q.callErr.run(last.id);
        for (const skId of last.skillIds) q.skillErr.run(skId);
      }
    }

    if (tsMs !== null) {
      st.lastTsMs = tsMs;
      st.lastType = rec.type;
    }

    return { added, cwd: null, ts, own: true };
  }
  ingestLine.flush = (fileId) => {
    const st = stateByFile.get(fileId);
    if (!st) return;
    if (st.statsDirty) {
      st.statsDirty = false;
      if (st.apiMs > 0 || st.toolMs > 0 || st.linesAdded > 0 || st.linesRemoved > 0) {
        q.upsertStats.run(fileId, st.apiMs, st.toolMs, st.linesAdded, st.linesRemoved);
      }
    }
    if (st.pathsDirty) {
      st.pathsDirty = false;
      const json = st.paths.toJSON();
      if (json) q.upsertTargetPaths.run(fileId, json);
    }
    const { lastType, lastTsMs, lastCalls, lastModel } = st;
    q.upsertParserState.run(fileId, JSON.stringify({ agy: { lastType, lastTsMs, lastCalls, lastModel } }));
  };
  ingestLine.reset = (fileId) => { stateByFile.delete(fileId); };
  return ingestLine;
}

// Titles, folders and subagent links of one source's conversations, from the archive folder of each of its roots: this
// machine's, or a machine's mirror, whose summaries name and link that machine's conversations only. The summaries of a mirror are another machine's file:
// read only when regular, a conversation only under its own key, and only its strings.
export function postScan(db, archiveDirs, source = "local") {
  const meta = new Map();
  const str = (v) => (typeof v === "string" && v ? v : null);
  for (const dir of archiveDirs) {
    try {
      for (const [id, m] of Object.entries(JSON.parse(readRegular(join(dir, "summaries.json"))) ?? {})) {
        if (!m || typeof m !== "object") continue;
        const was = meta.get(id);
        meta.set(id, Object.fromEntries(["title", "cwd", "parentId", "agentName"].map((k) => [k, str(m[k]) ?? was?.[k] ?? null])));
      }
    } catch { /* no readable summaries in this root */ }
  }
  if (!meta.size) return new Set();

  const allFiles = db.prepare("SELECT id, kind, session_id, agent_id, cwd FROM files WHERE provider = 'agy' AND source = ?").all(source);
  const byOwn = new Map();
  for (const f of allFiles) byOwn.set(f.agent_id ?? f.session_id, f);

  const rootOf = (id) => {
    let cur = id;
    const seen = new Set([cur]);
    while (meta.get(cur)?.parentId) {
      const next = meta.get(cur).parentId;
      if (!next || seen.has(next) || !byOwn.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur === id ? null : cur;
  };

  const existingSubs = new Map(db.prepare("SELECT agent_id, session_id, type, tool_use_id FROM subagents").all().map((s) => [s.agent_id, s]));
  const existingTitles = new Map(db.prepare("SELECT file_id, session_id, title FROM titles WHERE line = 0 AND kind = 'ai'").all().map((t) => [t.file_id, t]));

  const setCwd = db.prepare("UPDATE files SET cwd = ? WHERE id = ?");
  const setFileSub = db.prepare("UPDATE files SET kind = 'sub', session_id = ?, agent_id = ? WHERE id = ?");
  const setReqSub = db.prepare("UPDATE requests SET session_id = ?, agent_id = ?, is_sub = 1 WHERE file_id = ?");
  const setCallSub = db.prepare("UPDATE tool_calls SET session_id = ?, agent_id = ? WHERE file_id = ?");
  const setSkillSess = db.prepare("UPDATE skills SET session_id = ? WHERE file_id = ?");
  const setCompSub = db.prepare("UPDATE compactions SET session_id = ?, agent_id = ? WHERE file_id = ?");
  const setTitleSess = db.prepare("UPDATE titles SET session_id = ? WHERE file_id = ?");
  const delSession = db.prepare("DELETE FROM sessions WHERE id = ?");
  const putSub = db.prepare("INSERT OR REPLACE INTO subagents(agent_id, session_id, type, tool_use_id) VALUES (?, ?, ?, NULL)");
  const putTitle = db.prepare("INSERT OR REPLACE INTO titles(file_id, line, session_id, kind, title) VALUES (?, 0, ?, 'ai', ?)");

  const dirty = new Set();
  db.exec("BEGIN");
  try {
    for (const f of allFiles) {
      const ownId = f.agent_id ?? f.session_id;
      const m = meta.get(ownId);
      if (!m) continue;
      const root = rootOf(ownId);
      const sess = root ?? f.session_id;
      if (m.cwd && !f.cwd) {
        setCwd.run(m.cwd, f.id);
        dirty.add(sess);
      }
      if (root) {
        if (f.kind !== "sub" || f.session_id !== root || f.agent_id !== ownId) {
          setFileSub.run(root, ownId, f.id);
          setReqSub.run(root, ownId, f.id);
          setCallSub.run(root, ownId, f.id);
          setSkillSess.run(root, f.id);
          setCompSub.run(root, ownId, f.id);
          setTitleSess.run(root, f.id);
          if (f.kind === "main") delSession.run(f.session_id);
          dirty.add(f.session_id);
          dirty.add(root);
        }
        const type = m.agentName || "subagent";
        const curSub = existingSubs.get(ownId);
        if (!curSub || curSub.session_id !== root || curSub.type !== type || curSub.tool_use_id !== null) {
          putSub.run(ownId, root, type);
          dirty.add(root);
        }
      }
      if (m.title) {
        const curTitle = existingTitles.get(f.id);
        if (!curTitle || curTitle.session_id !== sess || curTitle.title !== m.title) {
          putTitle.run(f.id, sess, m.title);
          dirty.add(sess);
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return dirty;
}

// `agy --print /usage --output-format json`: what is left of each model group's windows (the same figures as /usage in
// agy). A bucket reports the fraction left; reset_time is empty while its window is untouched. The command is agy's own,
// run only when the dashboard's Refresh button asks, and costs no tokens.
export function quotaFromUsage(json, now = Date.now() / 1000) {
  const raw = json?.command?.data?.groups;
  const groups = (Array.isArray(raw) ? raw : []).map((g) => ({
    name: typeof g?.name === "string" ? g.name : null,
    windows: (Array.isArray(g?.buckets) ? g.buckets : []).flatMap((b) => {
      const left = num(b?.remaining_fraction);
      if (left === null) return [];
      const label = `${b.window ?? ""} ${b.id ?? ""}`.toLowerCase();
      const reset = Date.parse(b.reset_time);
      return [{ windowMinutes: /week/.test(label) ? 10080 : /5h|five/.test(label) ? 300 : null, usedPercent: Math.min(100, Math.max(0, Math.round((1 - left) * 1000) / 10)), resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : null }];
    }),
  })).filter((g) => g.windows.length);
  return groups.length ? quotaProvider("agy", { updatedAt: Math.floor(now), status: "ok", groups }) : null;
}

export function readUsage({ command = "agy", args = ["--print", "/usage", "--output-format", "json"], run = execFile, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = run(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) {
        if (err.code === "ENOENT") return reject(Object.assign(new Error("agy not found"), { code: "ENOENT" }));
        return reject(new Error(err.message));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("agy /usage gave no JSON"));
      }
    });
    child?.stdin?.end?.(); // nothing to say to agy, and it must not wait for input
  });
}

export const agy = { name: "agy", label, defaultPath, describe, listHost, syncMeta, createIngester, postScan, familyOf, displayModel };
