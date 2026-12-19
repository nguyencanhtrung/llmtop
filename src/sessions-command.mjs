import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { archiveFileOf, archiveLines } from "./archive.mjs";
import { COPY_ORDER, readDb } from "./db.mjs";
import { int, localTime, table } from "./format.mjs";
import { withLock } from "./lock.mjs";
import { unwrapAgyUserInput } from "./providers/agy.mjs";
import { rootErrorLines, scan } from "./scan.mjs";

const DEFAULT_LIMIT = 10;
const USER_TAIL_MAX = 500;
const ASSISTANT_TAIL_MAX = 800;
const CLAUDE_TEXT_TYPES = new Set(["text"]);
const CODEX_TEXT_TYPES = new Set(["output_text", "text"]);

export function parseLimit(raw) {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--limit needs a positive whole number, got ${raw}`);
  return n;
}

function stripTrailingSep(p) {
  if (typeof p !== "string" || !p) return null;
  let out = p;
  while (out.length > 1 && out.endsWith(sep)) out = out.slice(0, -1);
  return out;
}

function canonicalizeCwd(p) {
  if (typeof p !== "string" || !p) return null;
  let abs;
  try {
    abs = existsSync(p) ? realpathSync(p) : resolve(p);
  } catch {
    abs = resolve(p);
  }
  return stripTrailingSep(abs);
}

export function capText(text, max) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= max) return trimmed;
  let cut = trimmed.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd() || null;
}

function extractTextBlocks(content, allowedTypes) {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (b && typeof b === "object" && allowedTypes.has(b.type) && typeof b.text === "string") {
      const t = b.text.trim();
      if (t) parts.push(t);
    }
  }
  return parts.length ? parts.join("\n\n") : null;
}

function extractAssistantText(rec, provider) {
  if (!rec || typeof rec !== "object") return null;
  if (provider === "claude") {
    if (rec.type !== "assistant" || rec.isMeta || rec.isSidechain || rec.message?.model === "<synthetic>") return null;
    return extractTextBlocks(rec.message?.content, CLAUDE_TEXT_TYPES);
  }
  if (provider === "codex") {
    if (rec.type === "response_item" && rec.payload?.type === "message" && rec.payload?.role === "assistant") {
      return extractTextBlocks(rec.payload.content, CODEX_TEXT_TYPES);
    }
    if (rec.type === "event_msg" && rec.payload?.type === "agent_message" && typeof rec.payload?.message === "string") {
      return rec.payload.message.trim() || null;
    }
    return null;
  }
  if (provider === "agy") {
    if (rec.type !== "PLANNER_RESPONSE") return null;
    return extractTextBlocks(rec.content, CLAUDE_TEXT_TYPES);
  }
  return null;
}

async function readLastAssistantText(config, mainFile, provider) {
  if (!mainFile?.path || !mainFile?.provider || !mainFile?.source) return null;
  const file = archiveFileOf(config, mainFile);
  if (!existsSync(file)) return null;
  let last = null;
  try {
    for await (const { text } of archiveLines(file)) {
      let rec;
      try {
        rec = JSON.parse(text);
      } catch {
        continue;
      }
      const extracted = extractAssistantText(rec, provider);
      if (extracted) last = extracted;
    }
  } catch {
    return null;
  }
  return capText(last, ASSISTANT_TAIL_MAX);
}

function previewLine(text, max = 100) {
  if (!text) return "—";
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

export function sessionCwds(cwd) {
  const localCwdCache = new Map();
  const canonicalizeLocalCwd = (p) => {
    if (typeof p !== "string" || !p) return null;
    if (localCwdCache.has(p)) return localCwdCache.get(p);
    const res = canonicalizeCwd(p);
    localCwdCache.set(p, res);
    return res;
  };
  let targetCwd = null;
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || !cwd.trim()) throw new Error("--cwd needs a path");
    targetCwd = canonicalizeLocalCwd(cwd);
  }
  const cwdOf = (row) => {
    const raw = row.cwd ?? row.file_cwd;
    return (row.source ?? row.file_source ?? "local") === "local"
      ? canonicalizeLocalCwd(raw) : stripTrailingSep(raw);
  };
  return { targetCwd, cwdOf };
}

export const MAIN_FILE_JOIN = `LEFT JOIN files f ON f.id = (
  SELECT f2.id FROM files f2
  WHERE f2.session_id = s.id AND f2.kind = 'main'
  ORDER BY ${COPY_ORDER}
  LIMIT 1
)`;

export async function sessionsCommand({ config, options, out }) {
  const limit = parseLimit(options.limit);
  const { targetCwd, cwdOf } = sessionCwds(options.cwd);
  const includeTail = Boolean(options.tail);

  if (!options["no-scan"]) {
    for (const e of rootErrorLines(await scan(config))) process.stderr.write(`${e}\n`);
  }

  const db = readDb(config.database);
  let selected = [];
  const compactionCount = db.prepare("SELECT COUNT(*) AS n FROM compactions WHERE session_id = ?");
  const lastUserStmt = includeTail ? db.prepare("SELECT text FROM owner_messages WHERE session_id = ? ORDER BY ts DESC, line DESC LIMIT 1") : null;
  try {
    const sql = `SELECT
        s.id,
        s.provider,
        s.source,
        s.cwd,
        s.project,
        s.project_id,
        s.title,
        s.first_ts,
        s.last_ts,
        f.cwd AS file_cwd,
        f.lines AS file_lines,
        f.source AS file_source,
        f.provider AS file_provider,
        f.root AS file_root,
        f.path AS file_path
      FROM sessions s
      ${MAIN_FILE_JOIN}
      ORDER BY coalesce(s.last_ts, s.first_ts) DESC, s.id DESC${targetCwd === null ? " LIMIT ?" : ""}`;
    const stmt = db.prepare(sql);
    const iter = targetCwd === null ? stmt.iterate(limit) : stmt.iterate();
    for (const row of iter) {
      const rowCwd = cwdOf(row);
      if (targetCwd !== null && rowCwd !== targetCwd) continue;
      selected.push({ row, rowCwd });
      if (selected.length >= limit) break;
    }

    selected = selected.map(({ row, rowCwd }) => {
      const provider = row.provider ?? row.file_provider ?? null;
      const source = row.source ?? row.file_source ?? "local";
      const compactions = compactionCount.get(row.id)?.n ?? 0;
      const rawLastUser = lastUserStmt ? lastUserStmt.get(row.id)?.text ?? null : null;
      const cleanLastUser = rawLastUser === null ? null : (provider === "agy" ? unwrapAgyUserInput(rawLastUser) : rawLastUser);
      const lastUser = capText(cleanLastUser, USER_TAIL_MAX);
      const mainFile = row.file_path
        ? { source: row.file_source ?? source, provider: row.file_provider ?? provider, root: row.file_root, path: row.file_path }
        : null;
      return {
        session: {
          id: row.id,
          provider,
          source,
          cwd: rowCwd,
          project: row.project ?? null,
          project_id: row.project_id ?? null,
          title: row.title ?? null,
          first_ts: row.first_ts ?? null,
          last_ts: row.last_ts ?? null,
          lines: row.file_lines ?? 0,
          compactions,
        },
        lastUser,
        mainFile,
      };
    });
  } finally {
    db.close();
  }

  if (includeTail && selected.length) {
    await withLock(join(config.data, "write.lock"), async () => {
      for (const item of selected) {
        const lastAssistant = await readLastAssistantText(config, item.mainFile, item.session.provider);
        item.session.tail = {
          last_user: item.lastUser,
          last_assistant: lastAssistant,
        };
      }
    });
  }

  const sessions = selected.map((item) => item.session);

  if (options.json) {
    out.write(`${JSON.stringify({ cwd: targetCwd, sessions }, null, 1)}\n`);
    return 0;
  }

  if (!sessions.length) {
    out.write(`${targetCwd ? `no sessions for ${targetCwd}` : "no sessions"}\n`);
    return 0;
  }

  const at = localTime(config.timeZone);
  const lines = [
    table(sessions, [
      ["session", (s) => s.id.slice(0, 8)],
      ["last", (s) => at(s.last_ts ?? s.first_ts) || "—"],
      ["provider", (s) => s.provider ?? "—"],
      ["source", (s) => s.source ?? "local"],
      ["project", (s) => s.project ?? "—"],
      ["lines", (s) => int(s.lines), "r"],
      ["compact", (s) => int(s.compactions), "r"],
      ["title", (s) => previewLine(s.title, 40)],
    ]),
  ];
  if (includeTail) {
    for (const s of sessions) {
      lines.push("", `${s.id.slice(0, 8)}  user: ${previewLine(s.tail.last_user)}`, `${" ".repeat(8)}  asst: ${previewLine(s.tail.last_assistant)}`);
    }
  }
  out.write(`${lines.join("\n")}\n`);
  return 0;
}
