// Everything that knows the Codex CLI/IDE rollout format under ~/.codex/sessions and session_index.jsonl.
// Token counts in Codex include cached_input_tokens inside input_tokens, so uncached input is input - cached - write.
import { num, quotaProvider } from "./quota-shape.mjs";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { copyOther, readRegular } from "../archive.mjs";
import { createPathTracker, extractCommandDirs, isAbsPath } from "../paths.mjs";
import { zoner } from "../zone.mjs";

// Codex keeps its data under CODEX_HOME when set, else ~/.codex.
export const defaultPath = (env = process.env) => (env.CODEX_HOME ? join(resolve(env.CODEX_HOME), "sessions") : "~/.codex/sessions");
export const label = "Codex";

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const list = (p) => (isDir(p) ? readdirSync(p, { withFileTypes: true }) : []);

const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
export function describe(rel) {
  if (!rel.endsWith(".jsonl")) return null;
  const parts = rel.split(sep);
  const m = rel.match(UUID_TAIL);
  const sessionId = m ? m[1] : basename(rel, ".jsonl");
  return { rel, kind: "main", slug: parts[0] || "codex", sessionId, agentId: null };
}

export function listHost(root) {
  const transcripts = [];
  const walk = (dir) => {
    for (const e of list(dir)) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const d = describe(relative(root, abs));
        if (d) transcripts.push(d);
      }
    }
  };
  walk(root);
  return { transcripts, others: [] };
}

// Copy session_index.jsonl (sibling of sessions/) into the archive so titles survive host deletion.
export function syncMeta(root, archiveDir) {
  const idx = join(dirname(root), "session_index.jsonl");
  if (!existsSync(idx)) return 0;
  return copyOther(idx, join(archiveDir, "session_index.jsonl")) ? 1 : 0;
}

const CODEX_FAMILY_NAMES = {
  sol: "GPT Sol",
  luna: "GPT Luna",
  astra: "GPT Astra",
  terra: "GPT Terra",
  codex: "GPT Codex",
  "codex-mini": "GPT Codex Mini",
  "codex-max": "GPT Codex Max",
  "codex-auto-review": "Codex Review",
  mini: "GPT Mini",
  nano: "GPT Nano",
  pro: "GPT Pro",
};

export function familyOf(model) {
  const clean = model.replace(/\[.*\]$/, "").replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
  const m = clean.match(/^gpt-[\d.]+-([a-z][a-z0-9-]*)$/i);
  if (m) return m[1].toLowerCase();
  return clean;
}

export function displayModel(family) {
  if (CODEX_FAMILY_NAMES[family]) return CODEX_FAMILY_NAMES[family];
  const v = family.match(/^gpt-([\d.]+)$/i);
  if (v) return `GPT-${v[1]}`;
  return family;
}

const HARNESS_PREFIXES = ["<environment_context>", "<permissions instructions>", "<INSTRUCTIONS>", "<collaboration_mode>", "<turn_aborted>", "<subagent_notification>", "# AGENTS.md"];
function userMessageText(content) {
  const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((b) => b?.type === "input_text" || b?.type === "text").map((b) => b.text ?? "") : [];
  const kept = blocks.map((s) => s.trim()).filter((t) => t && !HARNESS_PREFIXES.some((p) => t.startsWith(p)));
  return kept.length ? kept.join("\n\n") : null;
}

function subagentTypeOf(source) {
  const s = source?.subagent;
  if (!s) return null;
  if (typeof s === "string") return s;
  if (s.other) return s.other;
  if (s.thread_spawn?.agent_role) return s.thread_spawn.agent_role;
  const k = Object.keys(s)[0];
  return k ?? "subagent";
}

function toolOutputText(payload) {
  const out = payload?.output;
  if (typeof out === "string") return out;
  if (Array.isArray(out)) return out.map((b) => (typeof b === "string" ? b : b?.text ?? "")).filter(Boolean).join("\n");
  return "";
}

function isToolError(payload, text) {
  if (payload?.is_error) return true;
  if (payload?.status === "error" || payload?.status === "failed") return true;
  if (/^Exit code:\s*[1-9]\d*/m.test(text)) return true;
  if (/^(?:Script failed|Tool call failed|Patch failed|Verification failed|Error:|Process exited with code [1-9]\d*)/m.test(text)) return true;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.metadata?.exit_code === "number" && parsed.metadata.exit_code !== 0) return true;
      if (parsed?.error || parsed?.is_error) return true;
    } catch { /* plain text output */ }
  }
  return false;
}

const WALL_TIME_RE = /\bWall time:?\s+([\d.]+)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)\b/i;
function parseToolDurationMs(text, callStartMs, outputTsMs) {
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const ms = parsed?.metadata?.duration_ms;
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) return Math.round(ms);
      const sec = parsed?.metadata?.duration_seconds;
      if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
    } catch { /* ignore */ }
  }
  const m = text.match(WALL_TIME_RE);
  if (m) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val >= 0) {
      const unit = m[2].toLowerCase();
      if (unit.startsWith("ms") || unit.startsWith("milli")) return Math.round(val);
      if (unit.startsWith("m")) return Math.round(val * 60_000);
      return Math.round(val * 1000);
    }
  }
  if (callStartMs !== null && Number.isFinite(outputTsMs)) {
    const dt = outputTsMs - callStartMs;
    if (dt >= 0 && dt < 600_000) return Math.round(dt);
  }
  return 0;
}

function callInputText(payload) {
  const parts = [];
  for (const raw of [payload?.input, payload?.arguments]) {
    if (typeof raw === "string" && raw) {
      parts.push(raw);
      if (raw.trimStart().startsWith("{")) {
        try {
          const o = JSON.parse(raw);
          for (const k of ["cmd", "command", "patch", "input", "path", "file_path", "target_file"]) {
            if (typeof o?.[k] === "string") parts.push(o[k]);
          }
        } catch { /* ignore */ }
      }
    } else if (raw && typeof raw === "object") {
      for (const v of Object.values(raw)) if (typeof v === "string") parts.push(v);
    }
  }
  return parts.join("\n");
}

const lineCount = (s) => (s ? s.replace(/\n$/, "").split("\n").length : 0);

function countUnifiedDiff(diff) {
  let added = 0;
  let removed = 0;
  for (const l of diff.split(/\r?\n/)) {
    if (l.startsWith("+++ ") || l.startsWith("--- ") || l.startsWith("@@")) continue;
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}

function countPatchLines(text) {
  if (!text.includes("*** Begin Patch")) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  const unesc = text.includes("*** Begin Patch\\n") ? text.replace(/\\n/g, "\n") : text;
  const re = /\*\*\* Begin Patch\r?\n([\s\S]*?)\*\*\* End Patch/g;
  let m;
  while ((m = re.exec(unesc)) !== null) {
    for (const line of m[1].split(/\r?\n/)) {
      if (line.startsWith("*** ") || line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@")) continue;
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}

const SKILL_PATH_RE = /([^\s"'`<>()\\]*?skills\/([a-z0-9][a-z0-9._-]{0,63})\/SKILL\.md)\b/gi;
const SKILL_DOLLAR_RE = /(?:^|[\s(`"'])\$([a-z][a-z0-9_-]{1,63})\b/g;
function skillSourceOf(path) {
  if (/\/builtin\/skills\//i.test(path)) return "builtin";
  if (/^~\/|\/(?:home|Users)\/[^/]+\/\.(?:agents|codex|claude|gemini)\//i.test(path)) return "personal";
  return "project";
}

function extractSkillPaths(text) {
  const seen = new Map();
  if (!/\/SKILL\.md/i.test(text)) return []; // SKILL_PATH_RE is slow on long output that names no skill
  SKILL_PATH_RE.lastIndex = 0;
  let m;
  while ((m = SKILL_PATH_RE.exec(text)) !== null) {
    const name = m[2].toLowerCase();
    if (!seen.has(name)) seen.set(name, skillSourceOf(m[1]));
  }
  return [...seen.entries()];
}

function extractDollarSkills(text) {
  const seen = new Set();
  SKILL_DOLLAR_RE.lastIndex = 0;
  let m;
  while ((m = SKILL_DOLLAR_RE.exec(text)) !== null) seen.add(m[1]);
  return [...seen];
}

const str = (v) => (typeof v === "string" && v ? v : null);
const modelOf = (v) => str(v) ?? str(v?.model);
const USAGE_FIELDS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"];

function usageIncrement(total, previous, last) {
  if (!total || !previous) return last;
  // A reset establishes a new baseline. A repeated snapshot (such as a rate-limit update) adds zero.
  if (total.total_tokens < previous.total_tokens) return null;
  return Object.fromEntries(USAGE_FIELDS.map((field) => [
    field, Math.max(0, (total[field] ?? 0) - (previous[field] ?? 0)),
  ]));
}

function parseParserState(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

export function createIngester(db, timeZone) {
  const zone = zoner(timeZone);
  const q = {
    record: db.prepare("INSERT OR IGNORE INTO records(uuid, file_id, line, type, ts) VALUES (?, ?, ?, ?, ?)"),
    request: db.prepare(`INSERT OR IGNORE INTO requests(message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family,
      effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    owner: db.prepare("INSERT OR IGNORE INTO owner_messages(uuid, file_id, line, session_id, ts, kind, text) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    call: db.prepare("INSERT OR IGNORE INTO tool_calls(id, file_id, line, session_id, agent_id, ts, name, model, is_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)"),
    result: db.prepare("UPDATE tool_calls SET is_error = ? WHERE id = ?"),
    skill: db.prepare("INSERT OR IGNORE INTO skills(id, file_id, line, session_id, ts, name, via, source, is_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
    skillErr: db.prepare("UPDATE skills SET is_error = 1 WHERE id = ?"),
    compaction: db.prepare(`INSERT OR IGNORE INTO compactions(uuid, file_id, line, session_id, agent_id, ts, trigger, pre_tokens, post_tokens, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    compactionWait: db.prepare("UPDATE compactions SET duration_ms = ? WHERE uuid = ? AND file_id = ? AND duration_ms IS NULL"),
    fileMeta: db.prepare(`INSERT INTO file_meta(file_id, parent_session_id, subagent_type, tool_use_id, repo_url) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET
        parent_session_id = COALESCE(excluded.parent_session_id, file_meta.parent_session_id),
        subagent_type = COALESCE(excluded.subagent_type, file_meta.subagent_type),
        tool_use_id = COALESCE(excluded.tool_use_id, file_meta.tool_use_id),
        repo_url = COALESCE(excluded.repo_url, file_meta.repo_url)`),
    getStats: db.prepare("SELECT api_ms, tool_ms, lines_added, lines_removed, target_paths, parser_state FROM file_meta WHERE file_id = ?"),
    upsertStats: db.prepare(`INSERT INTO file_meta(file_id, api_ms, tool_ms, lines_added, lines_removed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET api_ms = excluded.api_ms, tool_ms = excluded.tool_ms,
        lines_added = excluded.lines_added, lines_removed = excluded.lines_removed`),
    upsertTargetPaths: db.prepare(`INSERT INTO file_meta(file_id, target_paths) VALUES (?, ?)
      ON CONFLICT(file_id) DO UPDATE SET target_paths = excluded.target_paths`),
    upsertParserState: db.prepare(`INSERT INTO file_meta(file_id, parser_state) VALUES (?, ?)
      ON CONFLICT(file_id) DO UPDATE SET parser_state = excluded.parser_state`),
    backfillReqModel: db.prepare("UPDATE requests SET model = ?, family = ? WHERE file_id = ? AND model = 'unknown'"),
    backfillCallModel: db.prepare("UPDATE tool_calls SET model = ? WHERE file_id = ? AND model IS NULL"),
    backfillReqEffort: db.prepare("UPDATE requests SET effort = ? WHERE file_id = ? AND effort IS NULL"),
  };
  const stateByFile = new Map();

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
      const ps = parseParserState(prevStats?.parser_state);
      st = {
        launchCwd: file.cwd ?? null,
        cwd: str(ps?.cwd) ?? file.cwd ?? null,
        model: str(ps?.model) ?? null,
        effort: str(ps?.effort) ?? null,
        sawTokenRec: Boolean(ps?.sawTokenRec),
        lastTotal: ps?.lastTotal ?? null,
        lastCompactionLine: typeof ps?.lastCompactionLine === "number" ? ps.lastCompactionLine : -999,
        lastCompactionMs: ps?.lastCompactionMs ?? null,
        callStart: new Map(), callSkills: new Map(),
        turnStartMs: null, turnToolMs: 0, openApiMs: 0, lastWaitFromMs: null,
        completedApiMs: prevStats?.api_ms ?? 0, toolMs: prevStats?.tool_ms ?? 0,
        baseAdded: prevStats?.lines_added ?? 0, baseRemoved: prevStats?.lines_removed ?? 0,
        sawFileChange: Boolean(ps?.sawFileChange),
        fcAdded: 0, fcRemoved: 0, patchAdded: 0, patchRemoved: 0,
        paths: createPathTracker(prevStats?.target_paths ?? null),
        hadUnknownModel: Boolean(ps?.hadUnknownModel),
        hadNullEffort: Boolean(ps?.hadNullEffort),
        statsDirty: false, pathsDirty: false, stateDirty: false,
      };
      stateByFile.set(file.id, st);
    }
    const ownId = file.agent_id ?? file.session_id;
    const session = file.session_id;
    const agent = file.agent_id;
    const isSub = file.kind === "sub" ? 1 : 0;
    const p = rec.payload ?? {};
    const ts = rec.timestamp ?? p.timestamp ?? null;
    const parsedTs = ts ? Date.parse(ts) : NaN;
    const tsMs = Number.isFinite(parsedTs) ? parsedTs : null;
    let cwd = p.cwd ?? null;
    let added = 0;

    const setModel = (raw) => {
      const next = modelOf(raw);
      if (!next) return;
      if (!st.model && st.hadUnknownModel) {
        q.backfillReqModel.run(next, familyOf(next), file.id);
        q.backfillCallModel.run(next, file.id);
        st.hadUnknownModel = false;
        st.stateDirty = true;
      }
      if (st.model !== next) {
        st.model = next;
        st.stateDirty = true;
      }
    };
    const setEffort = (raw) => {
      const next = str(raw);
      if (!next) return;
      if (!st.effort && st.hadNullEffort) {
        q.backfillReqEffort.run(next, file.id);
        st.hadNullEffort = false;
        st.stateDirty = true;
      }
      if (st.effort !== next) {
        st.effort = next;
        st.stateDirty = true;
      }
    };

    const consumeOpenWait = () => {
      if (tsMs !== null && st.lastWaitFromMs !== null) {
        const dt = tsMs - st.lastWaitFromMs;
        if (dt > 0 && dt < 600_000) {
          st.openApiMs += dt;
          st.statsDirty = true;
        }
        st.lastWaitFromMs = null;
      }
    };
    const recordDollarSkills = (body) => {
      for (const name of extractDollarSkills(body)) {
        q.skill.run(`codex:${ownId}:${line}:cmd:${name}`, file.id, line, session, ts, name, "command", null, 0);
      }
    };

    const recordUsage = (msgId, u) => {
      if (!ts || !u) return false;
      const cacheRead = u.cached_input_tokens ?? 0;
      const cacheWrite = u.cache_write_input_tokens ?? 0;
      const input = Math.max(0, (u.input_tokens ?? 0) - cacheRead - cacheWrite);
      const output = u.output_tokens ?? 0;
      const thinking = u.reasoning_output_tokens ?? 0;
      if (!input && !output && !cacheRead && !cacheWrite) return false;
      if (!st.model && !st.hadUnknownModel) {
        st.hadUnknownModel = true;
        st.stateDirty = true;
      }
      if (!st.effort && !st.hadNullEffort) {
        st.hadNullEffort = true;
        st.stateDirty = true;
      }
      const model = st.model ?? "unknown";
      const { day, hour } = zone(ts);
      q.record.run(`codex:${ownId}:${line}`, file.id, line, rec.type, ts);
      q.request.run(msgId, file.id, line, session, agent, ts, day, hour, model, familyOf(model), st.effort ?? null, isSub,
        input, output, thinking, cacheRead, cacheWrite, cacheWrite ? 0 : null);
      return true;
    };

    const recordCompactionMarker = (type) => {
      if (line - st.lastCompactionLine <= 5) return;
      st.lastCompactionLine = line;
      st.lastCompactionMs = tsMs;
      st.stateDirty = true;
      const id = `codex:${ownId}:${line}`;
      q.record.run(id, file.id, line, type, ts);
      q.compaction.run(id, file.id, line, session, agent, ts, "auto", null, null, null);
      added = 1;
    };

    if (rec.type === "session_meta") {
      if (p.cwd) {
        st.launchCwd ??= p.cwd;
        if (st.cwd !== p.cwd) {
          st.cwd = p.cwd;
          st.stateDirty = true;
        }
      }
      const subType = subagentTypeOf(p.source);
      const metaSub = p.parent_thread_id || subType ? (subType ?? "subagent") : null;
      const repoUrl = p.git?.repository_url ?? null;
      if (metaSub || repoUrl) q.fileMeta.run(file.id, p.parent_thread_id ?? null, metaSub, null, repoUrl);
      setModel(p.model);
    } else if (rec.type === "turn_context") {
      if (p.cwd) {
        st.launchCwd ??= p.cwd;
        if (st.cwd !== p.cwd) {
          st.cwd = p.cwd;
          st.stateDirty = true;
        }
        if (p.cwd !== st.launchCwd && st.paths.add(p.cwd, { write: false })) st.pathsDirty = true;
      }
      setModel(p.model ?? p.collaboration_mode?.settings?.model);
      setEffort(p.effort ?? p.collaboration_mode?.settings?.reasoning_effort);
    } else if (rec.type === "world_state") {
      setModel(modelOf(p.state?.model) ?? modelOf(p.state?.collaboration_mode?.model) ?? modelOf(p.state?.collaboration_mode?.settings?.model));
      setEffort(p.state?.effort ?? p.state?.reasoning_effort ?? p.state?.collaboration_mode?.settings?.reasoning_effort);
    } else if (rec.type === "token_usage_record") {
      consumeOpenWait();
      if (!st.sawTokenRec) {
        st.sawTokenRec = true;
        st.stateDirty = true;
      }
      const msgId = `codex:${p.response_id || `${ownId}:${line}`}`;
      if (recordUsage(msgId, p.usage)) added = 1;
    } else if (rec.type === "compacted") {
      if (!st.model) setModel(p.resume_metadata?.previous_turn_settings?.model);
      if (!st.effort) setEffort(p.resume_metadata?.previous_turn_settings?.reasoning_effort ?? p.resume_metadata?.previous_turn_settings?.effort);
      recordCompactionMarker(rec.type);
    } else if (rec.type === "response_item") {
      if (p.type === "configuration_update") {
        setModel(p.model);
        setEffort(p.reasoning?.effort ?? p.effort);
      } else if (p.type === "message" && p.role === "user") {
        const msg = userMessageText(p.content);
        if (msg) {
          q.record.run(`codex:${ownId}:${line}`, file.id, line, "user", ts);
          q.owner.run(`codex:${ownId}:${line}`, file.id, line, session, ts, "typed", msg);
          recordDollarSkills(msg);
          if (tsMs !== null && st.turnStartMs === null) {
            st.turnStartMs = tsMs;
            st.turnToolMs = 0;
            st.openApiMs = 0;
          }
          if (tsMs !== null) st.lastWaitFromMs = tsMs;
          added = 1;
        }
      } else if (p.type === "message" || p.type === "reasoning") {
        consumeOpenWait();
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        consumeOpenWait();
        if (!st.model && !st.hadUnknownModel) {
          st.hadUnknownModel = true;
          st.stateDirty = true;
        }
        q.record.run(`codex:${ownId}:${line}`, file.id, line, p.type, ts);
        q.call.run(`codex:${p.call_id || `${ownId}:${line}`}`, file.id, line, session, agent, ts, p.name ?? "unknown", st.model ?? null);
        if (tsMs !== null && p.call_id) st.callStart.set(p.call_id, tsMs);
        const inputStr = callInputText(p);
        if (inputStr) {
          const patch = countPatchLines(inputStr);
          if (patch.added || patch.removed) {
            st.patchAdded += patch.added;
            st.patchRemoved += patch.removed;
            if (!st.sawFileChange) st.statsDirty = true;
          }
          if (inputStr.includes("*** ")) {
            const unesc = inputStr.includes("*** Begin Patch\\n") ? inputStr.replace(/\\n/g, "\n") : inputStr;
            for (const m of unesc.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*([^\r\n`"]+)/gm)) {
              if (st.paths.add(m[1].trim(), { isFile: true, write: true, baseCwd: st.cwd })) st.pathsDirty = true;
            }
          }
          const vars = new Map();
          for (const m of inputStr.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["'`]([^"'`\n]+)["'`]/g)) {
            if (isAbsPath(m[2]) || m[2].startsWith(".")) vars.set(m[1], m[2]);
          }
          for (const m of inputStr.matchAll(/(?:workdir|"workdir")\s*:\s*(?:["'`]([^"'`\n]+)["'`]|([A-Za-z_$][\w$]*))/g)) {
            const wd = m[1] ?? (m[2] ? vars.get(m[2]) : null);
            if (wd && st.paths.add(wd, { write: false, baseCwd: st.cwd })) st.pathsDirty = true;
          }
          for (const dir of extractCommandDirs(inputStr, st.cwd)) {
            if (st.paths.add(dir, { write: false })) st.pathsDirty = true;
          }
          const loadedSkills = extractSkillPaths(inputStr);
          if (loadedSkills.length) {
            const ids = [];
            for (const [idx, [skillName, source]] of loadedSkills.entries()) {
              const skId = `codex:${ownId}:${line}:agent:${skillName}:${idx}`;
              q.skill.run(skId, file.id, line, session, ts, skillName, "agent", source, 0);
              ids.push(skId);
            }
            if (p.call_id) st.callSkills.set(p.call_id, ids);
          }
        }
        added = 1;
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const outText = toolOutputText(p);
        const err = isToolError(p, outText);
        if (p.call_id) {
          q.result.run(err ? 1 : 0, `codex:${p.call_id}`);
          if (err && st.callSkills.has(p.call_id)) {
            for (const skId of st.callSkills.get(p.call_id)) q.skillErr.run(skId);
          }
          st.callSkills.delete(p.call_id);
        }
        const dur = parseToolDurationMs(outText, p.call_id ? (st.callStart.get(p.call_id) ?? null) : null, tsMs);
        if (p.call_id) st.callStart.delete(p.call_id);
        if (dur > 0) {
          st.toolMs += dur;
          st.turnToolMs += dur;
          st.statsDirty = true;
        }
        if (tsMs !== null) st.lastWaitFromMs = tsMs;
      } else if (p.type === "compaction") {
        recordCompactionMarker(p.type);
      }
    } else if (rec.type === "event_msg") {
      if (p.type === "thread_settings_applied") {
        const tsSettings = p.thread_settings;
        setModel(tsSettings?.model ?? tsSettings?.collaboration_mode?.settings?.model);
        setEffort(tsSettings?.reasoning_effort ?? tsSettings?.effort ?? tsSettings?.collaboration_mode?.settings?.reasoning_effort);
      } else if (p.type === "task_started" || p.type === "turn_started") {
        if (tsMs !== null) {
          st.turnStartMs = tsMs;
          st.turnToolMs = 0;
          st.openApiMs = 0;
          st.lastWaitFromMs = tsMs;
        }
      } else if (p.type === "task_complete" || p.type === "turn_complete") {
        const totalTurn = typeof p.duration_ms === "number" && p.duration_ms >= 0
          ? p.duration_ms
          : (st.turnStartMs !== null && tsMs !== null ? Math.max(0, tsMs - st.turnStartMs) : null);
        if (totalTurn !== null) {
          st.completedApiMs += Math.max(0, totalTurn - Math.min(totalTurn, st.turnToolMs));
          st.statsDirty = true;
        } else if (st.openApiMs > 0) {
          st.completedApiMs += st.openApiMs;
          st.statsDirty = true;
        }
        st.turnStartMs = null;
        st.turnToolMs = 0;
        st.openApiMs = 0;
        st.lastWaitFromMs = null;
      } else if (p.type === "user_message" && typeof p.message === "string" && p.message.trim()) {
        const body = p.message.trim();
        q.record.run(`codex:${ownId}:${line}`, file.id, line, "user", ts);
        q.owner.run(`codex:${ownId}:${line}`, file.id, line, session, ts, "typed", body);
        recordDollarSkills(body);
        if (tsMs !== null && st.turnStartMs === null) {
          st.turnStartMs = tsMs;
          st.turnToolMs = 0;
          st.openApiMs = 0;
        }
        if (tsMs !== null) st.lastWaitFromMs = tsMs;
        added = 1;
      } else if (p.type === "item_completed" && p.item?.type === "ContextCompaction") {
        const { started_at_ms: start, completed_at_ms: end } = p;
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start && str(p.item.id)) {
          const id = `codex:${ownId}:compaction:${p.item.id}`;
          if (q.record.run(id, file.id, line, p.item.type, ts).changes) {
            // The structural marker is written before the completion event, during the same compaction.
            const marker = st.lastCompactionMs;
            const updated = marker !== null && marker >= start && marker <= end &&
              q.compactionWait.run(end - start, `codex:${ownId}:${st.lastCompactionLine}`, file.id).changes;
            if (!updated) q.compaction.run(id, file.id, line, session, agent, ts, null, null, null, end - start);
            added = 1;
          }
        }
      } else if (p.type === "item_completed" && p.item?.type === "FileChange") {
        if (!p.item.status || p.item.status === "completed") {
          for (const [fp, ch] of Object.entries(p.item.changes ?? {})) {
            if (st.paths.add(fp, { isFile: true, write: true, baseCwd: st.cwd })) st.pathsDirty = true;
            if (ch?.type === "add") st.fcAdded += lineCount(ch.content);
            else if (ch?.type === "delete") st.fcRemoved += lineCount(ch.content);
            else if (ch?.type === "update" && typeof ch.unified_diff === "string") {
              const d = countUnifiedDiff(ch.unified_diff);
              st.fcAdded += d.added;
              st.fcRemoved += d.removed;
            }
          }
          if (!st.sawFileChange) {
            st.sawFileChange = true;
            st.stateDirty = true;
          }
          st.statsDirty = true;
        }
      } else if (p.type === "token_count" && !st.sawTokenRec && p.info) {
        consumeOpenWait();
        const tot = p.info.total_token_usage;
        const usage = usageIncrement(tot, st.lastTotal, p.info.last_token_usage);
        if (tot) {
          st.lastTotal = tot;
          st.stateDirty = true;
        }
        if (recordUsage(`codex:${ownId}:${line}`, usage)) added = 1;
      }
    }

    return { added, cwd, ts, own: true };
  }
  ingestLine.flush = (fileId) => {
    const st = stateByFile.get(fileId);
    if (!st) return;
    if (st.statsDirty) {
      st.statsDirty = false;
      const totalApiMs = Math.round(st.completedApiMs + st.openApiMs);
      const linesAdded = st.baseAdded + (st.sawFileChange ? st.fcAdded : st.patchAdded);
      const linesRemoved = st.baseRemoved + (st.sawFileChange ? st.fcRemoved : st.patchRemoved);
      if (totalApiMs > 0 || st.toolMs > 0 || linesAdded > 0 || linesRemoved > 0) {
        q.upsertStats.run(fileId, totalApiMs, Math.round(st.toolMs), linesAdded, linesRemoved);
      }
    }
    if (st.pathsDirty) {
      st.pathsDirty = false;
      const json = st.paths.toJSON();
      if (json) q.upsertTargetPaths.run(fileId, json);
    }
    if (st.stateDirty) {
      st.stateDirty = false;
      q.upsertParserState.run(fileId, JSON.stringify({
        cwd: st.cwd,
        model: st.model,
        effort: st.effort,
        sawTokenRec: st.sawTokenRec,
        lastTotal: st.lastTotal,
        lastCompactionLine: st.lastCompactionLine,
        lastCompactionMs: st.lastCompactionMs,
        sawFileChange: st.sawFileChange,
        hadUnknownModel: st.hadUnknownModel,
        hadNullEffort: st.hadNullEffort,
      }));
    }
  };
  ingestLine.reset = (fileId) => { stateByFile.delete(fileId); };
  return ingestLine;
}

// Titles and subagent links of one source's transcripts, from the archive folder of each of its roots: this machine's,
// or a machine's mirror, whose index names and links that machine's transcripts only. The index of a mirror is another machine's file: read only when regular,
// and only its strings are taken.
export function postScan(db, archiveDirs, source = "local") {
  const titles = new Map();
  for (const line of archiveDirs.flatMap((dir) => (readRegular(join(dir, "session_index.jsonl")) ?? "").split("\n"))) {
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      if (typeof o.id === "string" && typeof o.thread_name === "string" && o.thread_name) titles.set(o.id, o.thread_name);
    } catch { /* ignore malformed index line */ }
  }

  const allFiles = db.prepare("SELECT id, kind, session_id, agent_id FROM files WHERE provider = 'codex' AND source = ?").all(source);
  const byFileId = new Map();
  const byOwn = new Map();
  for (const f of allFiles) {
    byFileId.set(f.id, f);
    byOwn.set(f.agent_id ?? f.session_id, f);
  }

  const metas = db.prepare("SELECT m.file_id, m.parent_session_id, m.subagent_type, m.tool_use_id FROM file_meta m JOIN files f ON f.id = m.file_id WHERE f.provider = 'codex' AND f.source = ?").all(source);
  const parentOf = new Map();
  for (const m of metas) {
    const f = byFileId.get(m.file_id);
    if (f && m.parent_session_id) parentOf.set(f.agent_id ?? f.session_id, { parent: m.parent_session_id, type: m.subagent_type, toolUseId: m.tool_use_id });
  }
  const rootOf = (id) => {
    let cur = id;
    const seen = new Set([cur]);
    while (parentOf.has(cur)) {
      const next = parentOf.get(cur).parent;
      if (!next || seen.has(next) || !byOwn.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur === id ? null : cur;
  };

  const existingSubs = new Map(db.prepare("SELECT agent_id, session_id, type, tool_use_id FROM subagents").all().map((s) => [s.agent_id, s]));
  const existingTitles = new Map(db.prepare("SELECT file_id, session_id, title FROM titles WHERE line = 0 AND kind = 'custom'").all().map((t) => [t.file_id, t]));

  const setFileSub = db.prepare("UPDATE files SET kind = 'sub', session_id = ?, agent_id = ? WHERE id = ?");
  const setReqSub = db.prepare("UPDATE requests SET session_id = ?, agent_id = ?, is_sub = 1 WHERE file_id = ?");
  const setCallSub = db.prepare("UPDATE tool_calls SET session_id = ?, agent_id = ? WHERE file_id = ?");
  const setSkillSess = db.prepare("UPDATE skills SET session_id = ? WHERE file_id = ?");
  const setCompSub = db.prepare("UPDATE compactions SET session_id = ?, agent_id = ? WHERE file_id = ?");
  const setTitleSess = db.prepare("UPDATE titles SET session_id = ? WHERE file_id = ?");
  const delSession = db.prepare("DELETE FROM sessions WHERE id = ?");
  const putSub = db.prepare("INSERT OR REPLACE INTO subagents(agent_id, session_id, type, tool_use_id) VALUES (?, ?, ?, ?)");
  const putTitle = db.prepare("INSERT OR REPLACE INTO titles(file_id, line, session_id, kind, title) VALUES (?, 0, ?, 'custom', ?)");

  const dirty = new Set();
  db.exec("BEGIN");
  try {
    for (const f of allFiles) {
      const ownId = f.agent_id ?? f.session_id;
      const root = rootOf(ownId);
      const sess = root ?? f.session_id;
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
        const meta = parentOf.get(ownId);
        const type = meta?.type ?? "subagent";
        const toolUseId = meta?.toolUseId ?? null;
        const curSub = existingSubs.get(ownId);
        if (!curSub || curSub.session_id !== root || curSub.type !== type || curSub.tool_use_id !== toolUseId) {
          putSub.run(ownId, root, type, toolUseId);
          dirty.add(root);
        }
      }
      const title = titles.get(ownId);
      if (title) {
        const curTitle = existingTitles.get(f.id);
        if (!curTitle || curTitle.session_id !== sess || curTitle.title !== title) {
          putTitle.run(f.id, sess, title);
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

// Codex's newest plan limits: the rate_limits of token_count events in the newest rollouts. The newest event by its own
// timestamp wins, across the last QUOTA_FILES rollouts (names start with their date, so the newest sort last); credits and
// plan come from the newest event that carries them, so an event with credits only cannot hide the windows.
const QUOTA_FILES = 20;
const QUOTA_TAILS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024]; // a larger tail is read only while no windows were found

export function quotaFromEvent(ev) {
  const rl = ev?.payload?.type === "token_count" ? ev.payload.rate_limits : null;
  if (!rl || typeof rl !== "object") return null;
  const windows = ["primary", "secondary"].flatMap((k) => (num(rl[k]?.used_percent) === null ? [] : [{ windowMinutes: num(rl[k].window_minutes), usedPercent: rl[k].used_percent, resetsAt: num(rl[k].resets_at) }]));
  const credits = rl.credits && typeof rl.credits === "object" ? (rl.credits.unlimited ? "unlimited" : rl.credits.has_credits ? (rl.credits.balance == null ? null : String(rl.credits.balance)) : "none") : null;
  const plan = typeof rl.plan_type === "string" ? rl.plan_type : null;
  const at = Date.parse(ev.timestamp);
  return { windows, credits, plan, at: Number.isFinite(at) ? at / 1000 : null };
}

function newestRollouts(dir, limit) {
  const found = [];
  const walk = (d) => {
    if (found.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? 1 : -1));
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= limit) return;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) found.push(p);
    }
  };
  walk(dir);
  return found;
}

function lastQuotaEvents(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const mtime = fstatSync(fd).mtimeMs / 1000;
    let events = [];
    for (const want of QUOTA_TAILS) {
      const len = Math.min(size, want);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      events = [];
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.includes('"rate_limits"')) continue;
        try {
          const q = quotaFromEvent(JSON.parse(line));
          if (q) events.push({ ...q, at: q.at ?? mtime });
        } catch { /* a line cut by the tail, or not JSON */ }
      }
      if (events.some((e) => e.windows.length) || len === size) return events; // credits alone do not end the search: the windows may lie further back
    }
    return events; // the largest tail still showed no windows: keep what it did show, credits included
  } catch {
    return []; // a rollout that disappeared or cannot be read must not hide the others
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function latestQuota(dir) {
  const events = newestRollouts(dir, QUOTA_FILES).flatMap(lastQuotaEvents).sort((a, b) => a.at - b.at);
  const newest = (pick) => events.findLast((e) => pick(e));
  const withWindows = newest((e) => e.windows.length);
  if (!withWindows) return null;
  const credits = newest((e) => e.credits !== null)?.credits;
  const plan = newest((e) => e.plan !== null)?.plan ?? null;
  return quotaProvider("codex", { plan, updatedAt: Math.floor(withWindows.at), status: "ok", groups: [{ name: null, windows: withWindows.windows }], extras: credits === undefined ? {} : { credits } });
}

export const codex = { name: "codex", label, defaultPath, describe, listHost, syncMeta, createIngester, postScan, familyOf, displayModel };
