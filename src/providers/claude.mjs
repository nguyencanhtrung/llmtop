// Everything that knows the Claude Code transcript format: where transcripts sit in the projects folder,
// the shapes of their records, and the subagent meta files. Tool output is never stored.
import { num, quotaProvider } from "./quota-shape.mjs";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { readRegular } from "../archive.mjs";
import { firstLine } from "../derive.mjs";
import { createPathTracker, extractCommandDirs } from "../paths.mjs";
import { normalizeRepositoryId } from "../project-identity.mjs";
import { zoner } from "../zone.mjs";

export function extractPushRepoUrls(text) {
  if (typeof text !== "string" || !text) return { push: [], pr: [] };
  const push = new Set();
  for (const m of text.matchAll(/^To\s+(\S+)\s*$/gm)) {
    const id = normalizeRepositoryId(m[1]);
    if (id) push.add(id);
  }
  const pr = new Set();
  for (const m of text.matchAll(/https:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?=\/(?:pull|merge_requests)\/\d+|\/-\/merge_requests\/\d+)/g)) {
    const id = normalizeRepositoryId(m[0]);
    if (id) pr.add(id);
  }
  return { push: [...push], pr: [...pr] };
}

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const list = (p) => (isDir(p) ? readdirSync(p, { withFileTypes: true }) : []);

// Describe a transcript by its path relative to the projects folder:
// <slug>/<session>.jsonl (main) or <slug>/<session>/subagents/agent-<id>.jsonl (sub).
export function describe(rel) {
  const parts = rel.split(sep);
  if (parts.length === 2 && parts[1].endsWith(".jsonl")) return { rel, kind: "main", slug: parts[0], sessionId: parts[1].slice(0, -6), agentId: null };
  if (parts.length === 4 && parts[2] === "subagents" && /^agent-.+\.jsonl$/.test(parts[3]))
    return { rel, kind: "sub", slug: parts[0], sessionId: parts[1], agentId: parts[3].slice(6, -6) };
  return null;
}

// Transcripts and other session-folder files under a projects folder.
export function listHost(root) {
  const transcripts = [];
  const others = [];
  for (const slug of list(root)) {
    if (!slug.isDirectory()) continue;
    const slugDir = join(root, slug.name);
    for (const entry of list(slugDir)) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) transcripts.push(describe(join(slug.name, entry.name)));
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
      const walk = (dir) => {
        for (const e of list(dir)) {
          const abs = join(dir, e.name);
          if (e.isDirectory()) walk(abs);
          else if (e.isFile()) {
            const d = describe(relative(root, abs));
            if (d) transcripts.push(d);
            else others.push(relative(root, abs));
          }
        }
      };
      walk(join(slugDir, entry.name));
    }
  }
  return { transcripts, others };
}

const FAMILIES = ["opus", "sonnet", "haiku", "fable"];
// Claude Code keeps its data under CLAUDE_CONFIG_DIR when set, else ~/.claude.
export const defaultPath = (env = process.env) => (env.CLAUDE_CONFIG_DIR ? join(resolve(env.CLAUDE_CONFIG_DIR), "projects") : "~/.claude/projects");
export const label = "Claude";
const FAMILY_NAMES = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };
export const familyOf = (model) => FAMILIES.find((f) => model.includes(f)) ?? model;
export const displayModel = (family) => FAMILY_NAMES[family] ?? family;

// Text blocks that are not the owner's words even when they sit in a user record.
const NOT_OWNER = ["<system-reminder>", "<task-notification>", "<local-command", "<bash-", "Caveat:", "This session is being continued", "[Request interrupted"];

// The owner's typed text in a user record, or null. A slash command keeps its name and arguments.
export function ownerText(rec) {
  // Turns started by another session, an SDK call or a task notification are not typed by the owner.
  return rec.turnOrigin && rec.turnOrigin !== "human" ? null : promptText(rec);
}

// The prompt of a turn an SDK call started (`claude -p`), or null: it can name a session, but it is never the owner's.
// Only text that is a whole host block or slash command is read as one: other markup is the prompt's own.
const HOST_BLOCK = /^<(system-reminder|task-notification|local-command-(?:caveat|stdout|stderr)|bash-(?:input|stdout|stderr))>(?:(?!<\/\1>)[^])*<\/\1>$/;
const COMMAND_BLOCKS = /^(?:<(command-[a-z]+)>(?:(?!<\/\1>)[^])*<\/\1>\s*)+$/;
export const sdkPrompt = (rec) => (rec.turnOrigin === "sdk" ? promptText(rec, true) : null);

function promptText(rec, sdk = false) {
  if (rec.type !== "user" || rec.isMeta || rec.isSidechain || rec.isCompactSummary || rec.toolUseResult) return null;
  if (rec.origin?.kind && rec.origin.kind !== "human") return null;
  const content = rec.message?.content;
  const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text) : [];
  if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return null;
  const kept = [];
  for (const raw of blocks) {
    const text = raw.trim();
    if (!text) continue;
    const command = (!sdk || COMMAND_BLOCKS.test(text)) && text.match(/<command-name>([^<]*)<\/command-name>/);
    if (command) {
      const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1].trim();
      kept.push(args ? `${command[1]} ${args}` : command[1]);
      continue;
    }
    if (sdk ? HOST_BLOCK.test(text) : text.startsWith("<command-message>") || NOT_OWNER.some((p) => text.startsWith(p))) continue;
    kept.push(text);
  }
  return kept.length ? kept.join("\n\n") : null;
}

// Where a skill was loaded from, by the folder the host names when it loads one: the host's own bundled skills,
// a plugin's, the user's own under ~/.claude/skills, or a project's .claude/skills.
export function skillSource(dir, home = homedir(), env = process.env) {
  const personal = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, ".claude");
  if (dir.includes("/bundled-skills/")) return "builtin";
  if (dir.includes("/skills-plugin/") || dir.includes("/.claude/plugins/") || dir.startsWith(join(personal, "plugins") + sep)) return "plugin";
  if (dir.startsWith(join(home, ".claude", "skills") + sep) || dir.startsWith(join(personal, "skills") + sep)) return "personal";
  if (dir.includes(`${sep}.claude${sep}skills${sep}`)) return "project";
  return "other";
}

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n") : "");

// hasFile(sessionId): whether a main transcript of that session is known; its records are left to it.
export function createIngester(db, timeZone, hasFile = () => false) {
  const zone = zoner(timeZone);
  const q = {
    record: db.prepare("INSERT OR IGNORE INTO records(uuid, file_id, line, type, ts) VALUES (?, ?, ?, ?, ?)"),
    repeat: db.prepare("INSERT OR IGNORE INTO repeats(file_id, message_id) VALUES (?, ?)"),
    // Assistant blocks can carry successive cumulative snapshots of the same response.
    // Keep the original placement and merge counters only from its owning transcript.
    request: db.prepare(`INSERT INTO requests(message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family,
      effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        input = MAX(requests.input, excluded.input),
        output = MAX(requests.output, excluded.output),
        thinking = MAX(requests.thinking, excluded.thinking),
        cache_read = MAX(requests.cache_read, excluded.cache_read),
        cache_write = MAX(requests.cache_write, excluded.cache_write),
        cache_write_1h = COALESCE(MAX(requests.cache_write_1h, excluded.cache_write_1h), requests.cache_write_1h, excluded.cache_write_1h)
      WHERE requests.file_id = excluded.file_id`),
    owner: db.prepare("INSERT OR IGNORE INTO owner_messages(uuid, file_id, line, session_id, ts, kind, text) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    call: db.prepare("INSERT OR IGNORE INTO tool_calls(id, file_id, line, session_id, agent_id, ts, name, model, is_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)"),
    result: db.prepare("UPDATE tool_calls SET is_error = ? WHERE id = ?"),
    skill: db.prepare("INSERT OR IGNORE INTO skills(id, file_id, line, session_id, ts, name, via, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
    skillResult: db.prepare("UPDATE skills SET is_error = ? WHERE id = ?"),
    skillSource: db.prepare("UPDATE skills SET source = ? WHERE id = ?"),
    compaction: db.prepare(`INSERT OR IGNORE INTO compactions(uuid, file_id, line, session_id, agent_id, ts, trigger, pre_tokens, post_tokens, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    boundaryBefore: db.prepare("SELECT 1 FROM compactions WHERE file_id = ? AND line BETWEEN ? AND ? AND trigger IS NOT NULL LIMIT 1"),
    cost: db.prepare(`INSERT OR REPLACE INTO cost_states(file_id, line, session_id, start_ms, cost, incomplete, api_ms, tool_ms,
      lines_added, lines_removed, model_usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    title: db.prepare("INSERT OR REPLACE INTO titles(file_id, line, session_id, kind, title) VALUES (?, ?, ?, ?, ?)"),
    // Only the first SDK prompt of a transcript names it.
    sdkTitle: db.prepare(`INSERT INTO titles(file_id, line, session_id, kind, title, ts_ms) SELECT ?, ?, ?, 'sdk', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM titles WHERE file_id = ? AND kind = 'sdk')`),
    getFileMeta: db.prepare("SELECT api_ms, target_paths, repo_url, parser_state FROM file_meta WHERE file_id = ?"),
    upsertFileMeta: db.prepare(`INSERT INTO file_meta(file_id, api_ms, target_paths, repo_url, parser_state) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET api_ms = excluded.api_ms, target_paths = excluded.target_paths, repo_url = excluded.repo_url, parser_state = excluded.parser_state`),
  };
  const stateByFile = new Map();
  const CLAUDE_WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  const CLAUDE_READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
  const MAX_API_SPAN_MS = 600_000;

  // file: { id, kind, session_id, agent_id }. Returns how many records were added, and the line's cwd and timestamp.
  function ingestLine(file, line, text) {
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      return { added: 0 };
    }
    if (!rec || typeof rec !== "object" || rec.type === "session-owner") return { added: 0 };
    const session = file.session_id;
    const agent = file.agent_id;
    // A line copied into a continuation or fork keeps the id of the session that wrote it.
    const foreign = Boolean(rec.sessionId) && rec.sessionId !== session;
    const seen = { cwd: rec.cwd, ts: rec.timestamp, own: rec.sessionId === session };
    let st = stateByFile.get(file.id);
    if (!st) {
      const prev = file.lines > 0 ? q.getFileMeta.get(file.id) : null;
      let parsedState = null;
      if (prev?.parser_state) {
        try {
          const raw = JSON.parse(prev.parser_state);
          if (raw && typeof raw === "object") parsedState = raw;
        } catch { /* ignore malformed parser_state */ }
      }
      const strSet = (arr) => new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
      const apiStarts = new Map();
      if (Array.isArray(parsedState?.apiStarts)) {
        for (const pair of parsedState.apiStarts) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && pair[0] && Number.isFinite(pair[1])) {
            apiStarts.set(pair[0], pair[1]);
          }
        }
      }
      const rawSpan = parsedState?.lastApiSpan;
      const lastApiSpan = rawSpan && typeof rawSpan === "object" && typeof rawSpan.msgId === "string" && rawSpan.msgId
        && Number.isFinite(rawSpan.startMs) && Number.isFinite(rawSpan.endMs)
        ? { msgId: rawSpan.msgId, startMs: rawSpan.startMs, endMs: rawSpan.endMs }
        : null;
      st = {
        launchCwd: file.cwd ?? null,
        cwd: file.cwd ?? null,
        apiMs: prev?.api_ms ?? 0,
        apiMsDirty: false,
        apiStarts,
        lastApiSpan,
        paths: createPathTracker(prev?.target_paths ?? null),
        pathsDirty: false,
        repoUrl: prev?.repo_url ?? null,
        repoUrlDirty: false,
        stateDirty: false,
        pushIds: strSet(parsedState?.pushIds),
        prIds: strSet(parsedState?.prIds),
        bashCalls: strSet(parsedState?.bashCalls),
      };
      stateByFile.set(file.id, st);
    }
    if (!foreign && rec.cwd) {
      st.launchCwd ??= rec.cwd;
      st.cwd = rec.cwd;
      if (rec.cwd !== st.launchCwd && st.paths.add(rec.cwd, { write: false })) st.pathsDirty = true;
    }

    if (rec.type === "cost-state") {
      // Per model: the host's cost and the tokens it priced; `split` tells whether 5m and 1h cache writes are told apart.
      const models = Object.fromEntries(Object.entries(rec.modelUsage ?? {}).map(([m, u]) => [m, {
        cost: u?.costUSD ?? null, input: u?.inputTokens ?? 0, output: u?.outputTokens ?? 0, read: u?.cacheReadInputTokens ?? 0,
        write: u?.cacheCreationInputTokens ?? 0, w5: u?.cacheCreationEphemeral5mInputTokens ?? 0, w1: u?.cacheCreationEphemeral1hInputTokens ?? 0,
        split: u?.cacheCreationEphemeral5mInputTokens !== undefined || u?.cacheCreationEphemeral1hInputTokens !== undefined, web: u?.webSearchRequests ?? 0,
      }]));
      q.cost.run(file.id, line, session, rec.startTime ?? null, rec.totalCostUSD ?? null, rec.hasUnknownModelCost ? 1 : 0,
        rec.totalAPIDuration ?? null, rec.totalToolDuration ?? null, rec.totalLinesAdded ?? null, rec.totalLinesRemoved ?? null, JSON.stringify(models));
      return { added: 1, ...seen };
    }
    if (rec.type === "custom-title" && rec.customTitle) {
      q.title.run(file.id, line, session, "custom", rec.customTitle);
      return { added: 1, ...seen };
    }
    if (rec.type === "ai-title" && rec.aiTitle) {
      q.title.run(file.id, line, session, "ai", rec.aiTitle);
      return { added: 1, ...seen };
    }
    // Read before repeated records are skipped, as each copy of a transcript holds its own titles.
    // Titles are printed in a terminal too, so control characters become spaces.
    const sdk = file.kind === "main" && !foreign
      ? firstLine((sdkPrompt(rec) ?? "").replace(/[\r\v\f\x85\u2028\u2029]/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]+/g, " "))?.replace(/[\uD800-\uDBFF]$/, "") : null;
    if (sdk) q.sdkTitle.run(file.id, line, session, sdk, Date.parse(rec.timestamp) || null, file.id);
    if (rec.type === "api-request") {
      if (!(foreign && hasFile(rec.sessionId)) && typeof rec.id === "string" && rec.id && rec.timestamp) {
        const tsMs = Date.parse(rec.timestamp);
        if (Number.isFinite(tsMs)) {
          st.apiStarts.set(rec.id, tsMs);
          if (st.apiStarts.size > 32) st.apiStarts.delete(st.apiStarts.keys().next().value);
          st.stateDirty = true;
        }
      }
      return { added: 0, ...seen };
    }
    if (!rec.uuid) return { added: 0, ...seen };

    // A copied record belongs to the file of the session that wrote it, whichever file is read first;
    // here only note which requests it repeats. A copy whose original file is gone is kept here.
    if ((foreign && hasFile(rec.sessionId)) || q.record.run(rec.uuid, file.id, line, rec.type, rec.timestamp ?? null).changes === 0) {
      if (rec.type === "assistant" && rec.message?.id) q.repeat.run(file.id, rec.message.id);
      return { added: 0, ...seen, own: false };
    }

    if (rec.type === "system" && rec.subtype === "compact_boundary") {
      // The boundary carries what the compaction did; the summary record after it names it as the anchor of what was kept,
      // so both resolve to one row keyed by the summary.
      const m = rec.compactMetadata ?? {};
      const key = m.preservedSegment?.anchorUuid ?? m.preservedMessages?.anchorUuid ?? rec.uuid;
      q.compaction.run(key, file.id, line, session, agent, rec.timestamp ?? null, m.trigger ?? null, m.preTokens ?? null, m.postTokens ?? null, m.durationMs ?? null);
    } else if (rec.type === "assistant") {
      const msg = rec.message ?? {};
      const u = msg.usage;
      if (msg.id && u && msg.model !== "<synthetic>" && rec.timestamp) {
        const { day, hour } = zone(rec.timestamp);
        q.request.run(msg.id, file.id, line, session, agent, rec.timestamp, day, hour, msg.model ?? "unknown", familyOf(msg.model ?? "unknown"),
          rec.effort ?? null, file.kind === "sub" ? 1 : 0, u.input_tokens ?? 0, u.output_tokens ?? 0,
          u.output_tokens_details?.thinking_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0,
          u.cache_creation?.ephemeral_1h_input_tokens ?? null);
      }
      // Provisional API time for running sessions before Claude writes cost-state;
      // derive.mjs always prefers cost_states.api_ms once present.
      if (msg.id && msg.model !== "<synthetic>" && rec.timestamp && typeof rec.requestRef === "string") {
        const tsMs = Date.parse(rec.timestamp);
        if (Number.isFinite(tsMs)) {
          if (st.lastApiSpan && st.lastApiSpan.msgId === msg.id) {
            const cappedEnd = Math.min(tsMs, st.lastApiSpan.startMs + MAX_API_SPAN_MS);
            const extra = cappedEnd - st.lastApiSpan.endMs;
            if (extra > 0) {
              st.apiMs += Math.round(extra);
              st.lastApiSpan.endMs = cappedEnd;
              st.apiMsDirty = true;
              st.stateDirty = true;
            }
          } else if (st.apiStarts.has(rec.requestRef)) {
            const startMs = st.apiStarts.get(rec.requestRef);
            st.apiStarts.delete(rec.requestRef);
            const dt = tsMs - startMs;
            if (dt >= 0) {
              const clamped = Math.min(dt, MAX_API_SPAN_MS);
              if (clamped > 0) {
                st.apiMs += Math.round(clamped);
                st.apiMsDirty = true;
              }
              st.lastApiSpan = { msgId: msg.id, startMs, endMs: startMs + clamped };
            }
            st.stateDirty = true;
          }
        }
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (b?.type === "tool_use" && b.id) {
          q.call.run(b.id, file.id, line, session, agent, rec.timestamp ?? null, b.name ?? "unknown", msg.model ?? null);
          if (CLAUDE_WRITE_TOOLS.has(b.name)) {
            const fp = b.input?.file_path ?? b.input?.notebook_path;
            if (st.paths.add(fp, { isFile: true, write: true, baseCwd: st.cwd })) st.pathsDirty = true;
          } else if (CLAUDE_READ_TOOLS.has(b.name)) {
            if (b.input?.file_path && st.paths.add(b.input.file_path, { isFile: true, write: false, baseCwd: st.cwd })) st.pathsDirty = true;
            if (b.input?.path && st.paths.add(b.input.path, { isFile: false, write: false, baseCwd: st.cwd })) st.pathsDirty = true;
          } else if (b.name === "Bash" && typeof b.input?.command === "string") {
            const dirs = extractCommandDirs(b.input.command, st.cwd);
            for (const dir of dirs) {
              if (st.paths.add(dir, { write: false })) st.pathsDirty = true;
            }
            if (/\bgit\s+push\b|\bgh\s+pr\s+create\b/.test(b.input.command)
              && st.launchCwd && st.cwd === st.launchCwd
              && dirs.every((d) => d === st.launchCwd || d.startsWith(st.launchCwd + sep))) {
              if (!st.bashCalls.has(b.id)) {
                st.bashCalls.add(b.id);
                st.stateDirty = true;
              }
            }
          }
        }
        // A skill the agent called; a plugin's skill is named plugin:skill. Its folder, when the host loads it, follows.
        if (b?.type === "tool_use" && b.id && b.name === "Skill") {
          const name = String(b.input?.skill ?? "unknown").replace(/^\//, "");
          q.skill.run(b.id, file.id, line, session, rec.timestamp ?? null, name, "agent", name.includes(":") ? "plugin" : null);
        }
      }
    } else if (rec.type === "user") {
      const content = rec.message?.content;
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "tool_result" && b.tool_use_id) {
          q.result.run(b.is_error ? 1 : 0, b.tool_use_id);
          q.skillResult.run(b.is_error ? 1 : 0, b.tool_use_id);
          if (st.bashCalls.delete(b.tool_use_id)) {
            st.stateDirty = true;
            if (!b.is_error) {
              const { push, pr } = extractPushRepoUrls(textOf(b.content));
              for (const id of push) st.pushIds.add(id);
              for (const id of pr) st.prIds.add(id);
              const nextUrl = st.pushIds.size === 1 ? `https://${[...st.pushIds][0].slice(4)}`
                : st.pushIds.size === 0 && st.prIds.size === 1 ? `https://${[...st.prIds][0].slice(4)}` : null;
              if (nextUrl !== st.repoUrl) {
                st.repoUrl = nextUrl;
                st.repoUrlDirty = true;
              }
            }
          }
        }
      }
      const body = textOf(content);
      // The host loads a skill with a record naming its folder, tied to the agent's call or to the typed command before it.
      const loaded = rec.isMeta && body.match(/^Base directory for this skill: (.+)/);
      if (loaded) q.skillSource.run(skillSource(loaded[1].trim()), rec.sourceToolUseID ?? rec.parentUuid ?? "");
      // A typed slash command; it counts as a skill once the host loads one for it, which a built-in command never does.
      const command = file.kind === "main" && !rec.isMeta && !rec.isSidechain && body.match(/<command-name>\/?([^<]+)<\/command-name>/);
      if (command) q.skill.run(rec.uuid, file.id, line, session, rec.timestamp ?? null, command[1].trim(), "command", null);
      // A summary with no boundary just before it (older hosts) still counts, without the boundary's figures.
      if (rec.isCompactSummary && !q.boundaryBefore.get(file.id, line - 50, line)) q.compaction.run(rec.uuid, file.id, line, session, agent, rec.timestamp ?? null, null, null, null, null);
      if (file.kind === "main") {
        const typed = ownerText(rec);
        if (typed) q.owner.run(rec.uuid, file.id, line, session, rec.timestamp ?? null, "typed", typed);
        const answers = rec.toolUseResult?.answers;
        if (answers && typeof answers === "object" && !rec.isSidechain) {
          Object.values(answers).forEach((a, i) => {
            if (typeof a === "string" && a.trim()) q.owner.run(`${rec.uuid}#${i}`, file.id, line, session, rec.timestamp ?? null, "popup", a.trim());
          });
        }
      }
    }
    return { added: 1, ...seen };
  }
  ingestLine.flush = (fileId) => {
    const st = stateByFile.get(fileId);
    if (!st || (!st.apiMsDirty && !st.pathsDirty && !st.repoUrlDirty && !st.stateDirty)) return;
    st.apiMsDirty = false;
    st.pathsDirty = false;
    st.repoUrlDirty = false;
    st.stateDirty = false;
    const stateOut = {};
    if (st.pushIds.size) stateOut.pushIds = [...st.pushIds];
    if (st.prIds.size) stateOut.prIds = [...st.prIds];
    if (st.bashCalls.size) stateOut.bashCalls = [...st.bashCalls];
    if (st.apiStarts.size) stateOut.apiStarts = [...st.apiStarts];
    if (st.lastApiSpan) stateOut.lastApiSpan = st.lastApiSpan;
    const parserState = Object.keys(stateOut).length ? JSON.stringify(stateOut) : null;
    q.upsertFileMeta.run(fileId, st.apiMs > 0 ? st.apiMs : null, st.paths.toJSON(), st.repoUrl, parserState);
  };
  ingestLine.reset = (fileId) => { stateByFile.delete(fileId); };
  return ingestLine;
}

// The type and parent tool call of a subagent, from the meta file archived beside its transcript. The file may be
// another machine's: only a regular file is read, and only strings are taken from it.
export function subagentMeta(archiveDir, d) {
  const str = (v) => (typeof v === "string" && v ? v : null);
  try {
    const m = JSON.parse(readRegular(join(archiveDir, d.rel.replace(/\.jsonl$/, ".meta.json"))));
    return { type: str(m.agentType), toolUseId: str(m.toolUseId) };
  } catch {
    // No readable meta file: the subagent has no recorded type.
    return { type: null, toolUseId: null };
  }
}

// Claude Code's statusLine input -> quota. Every rate_limits entry with used_percentage is a window; spend_limit is a
// gateway budget, not a plan window.
const WINDOW_MINUTES = { five_hour: 300, seven_day: 10080 };
export function quotaFromStatusline(input, now = Date.now() / 1000) {
  const windows = [];
  for (const [key, w] of Object.entries(input?.rate_limits ?? {})) {
    if (key === "spend_limit" || num(w?.used_percentage) === null) continue;
    windows.push({ key, windowMinutes: WINDOW_MINUTES[key] ?? null, usedPercent: w.used_percentage, resetsAt: num(w.resets_at) });
  }
  if (!windows.length) return null;
  const cost = num(input?.cost?.total_cost_usd);
  return quotaProvider("claude", { updatedAt: Math.floor(now), status: "ok", groups: [{ name: null, windows }], extras: cost === null ? {} : { costUsd: cost } });
}

export const claude = { name: "claude", label, defaultPath, describe, listHost, createIngester, subagentMeta, familyOf, displayModel };
