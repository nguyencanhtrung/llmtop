import { archiveFileOf, readLine } from "./archive.mjs";
import { readDb } from "./db.mjs";

// <session>[/<agent-id>]:<line>, where <session> is an id or an unambiguous prefix. A session held by several machines
// is one session: its line is read from the copy the session's figures come from, then from the others.
export async function show(config, ref) {
  const m = ref?.match(/^([0-9a-f-]+)(?:\/([\w-]+))?:(\d+)$/);
  if (!m) throw new Error(`expected <session>:<line> or <session>/<agent-id>:<line>, got ${ref ?? "nothing"}`);
  const [, prefix, agent, line] = m;
  const db = readDb(config.database);
  const from = "FROM files f LEFT JOIN sessions s ON s.id = f.session_id";
  const order = "ORDER BY f.source = s.source DESC, f.source = 'local' DESC, f.id";
  const rows = agent
    ? db.prepare(`SELECT f.source, f.provider, f.path, f.session_id ${from} WHERE f.kind = 'sub' AND f.session_id LIKE ? AND f.agent_id = ? ${order}`).all(`${prefix}%`, agent)
    : db.prepare(`SELECT f.source, f.provider, f.path, f.session_id ${from} WHERE f.kind = 'main' AND f.session_id LIKE ? ${order}`).all(`${prefix}%`);
  db.close();
  if (rows.length === 0) throw new Error(`no archived transcript matches ${prefix}${agent ? `/${agent}` : ""}`);
  const sessions = new Set(rows.map((r) => r.session_id)).size;
  if (sessions > 1) throw new Error(`${prefix} matches ${sessions} sessions; give more of the id`);
  for (const row of rows) {
    const text = await readLine(archiveFileOf(config, row), Number(line));
    if (text !== null) return text;
  }
  throw new Error(`${ref}: the archive has no line ${line}`);
}
