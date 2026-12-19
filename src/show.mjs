import { existsSync } from "node:fs";
import { join } from "node:path";
import { archiveFileOf, readLine } from "./archive.mjs";
import { COPY_ORDER, readDb } from "./db.mjs";
import { withLock } from "./lock.mjs";

// <session>[/<agent-id>]:<line>, where <session> is an id or an unambiguous prefix. A session held by several machines
// is one session: its line is read from the copy of the machine the session is counted for, and from no other.
export function show(config, ref) {
  // Keep the chosen archive generation available through the complete line read.
  return withLock(join(config.data, "write.lock"), () => showLocked(config, ref));
}

async function showLocked(config, ref) {
  const m = ref?.match(/^([0-9a-f-]+)(?:\/([\w-]+))?:(\d+)$/);
  if (!m) throw new Error(`expected <session>:<line> or <session>/<agent-id>:<line>, got ${ref ?? "nothing"}`);
  const [, prefix, agent, line] = m;
  const db = readDb(config.database);
  const from = `SELECT source, provider, root, path, session_id FROM files
    WHERE session_id LIKE ? AND source = coalesce((SELECT s.source FROM sessions s WHERE s.id = files.session_id), source)`;
  const rows = agent
    ? db.prepare(`${from} AND kind = 'sub' AND agent_id = ? ORDER BY ${COPY_ORDER}`).all(`${prefix}%`, agent)
    : db.prepare(`${from} AND kind = 'main' ORDER BY ${COPY_ORDER}`).all(`${prefix}%`);
  db.close();
  if (rows.length === 0) throw new Error(`no archived transcript matches ${prefix}${agent ? `/${agent}` : ""}`);
  const sessions = new Set(rows.map((r) => r.session_id)).size;
  if (sessions > 1) throw new Error(`${prefix} matches ${sessions} sessions; give more of the id`);
  const file = archiveFileOf(config, rows[0]);
  if (!existsSync(file)) throw new Error(`${ref}: the transcript's copy is gone (${file})${rows[0].source === "local" ? "" : `; sync machine ${rows[0].source} again`}`);
  const text = await readLine(file, Number(line));
  if (text === null) throw new Error(`${ref}: the archive has no line ${line}`);
  return text;
}
