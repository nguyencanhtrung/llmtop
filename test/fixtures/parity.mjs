import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../../src/config.mjs";
import { scan } from "../../src/scan.mjs";
import { usageCommand } from "../../src/usage-command.mjs";

export const USAGE_GROUPINGS = [
  "day", "hour", "model", "provider", "machine", "effort", "project", "session", "tool", "skill", "subagent",
];

// Global exclusions: bookkeeping that cannot match an archive-only rebuild.
// Every other table in sqlite_master is compared automatically without editing this file.
export const EXCLUDED = {
  "files.id": "autoincrement rowid; replaced by stable (source, provider, root, path) key",
  "files.ctime_ms": "filesystem stat ctime of the host file; differs when rebuilding from archive alone",
  "files.live": "whether the host transcript file still exists; archive-only rebuild uses empty host dirs",
  "files.generation": "rewrite counter incremented during incremental scans; archive rebuild starts at 0",
  "files.mirror_fingerprint": "sync bookkeeping for mirror change detection",
  "meta.replay:*[3]": "generation element of replay:* copySignature is the same rewrite counter as files.generation; archive rebuild restarts it at 0",
  owner_text_data: "FTS5 internal segment storage; byte layout depends on insert/delete order, indexed terms are compared via fts5vocab over owner_text",
  owner_text_idx: "FTS5 internal segment B-tree index; structure depends on insert/delete order, indexed terms are compared via fts5vocab over owner_text",
  owner_text_docsize: "FTS5 internal rowid-keyed document lengths; indexed term offsets and positions are compared via fts5vocab over owner_text",
  owner_text_config: "FTS5 internal index metadata (version/configuration); indexed terms are compared via fts5vocab over owner_text",
  "owner_text (copy order)": "FTS5 splits temp home paths into separate terms before normalize runs; each home's index is compared with its rebuild and owner_messages text is compared normalized across orders",
};

// Known src/ differences that a caller must opt into by name (`known: ["..."]`).
// They are never excluded globally so other tests still catch regressions in those columns.
export const KNOWN_DIFFS = {
  "subagent-meta-rebuild": {
    rebuildOnly: true,
    columns: ["subagents.type", "subagents.tool_use_id"],
    usageGroupings: ["subagent"],
    reason: "copiedMeta in scanInto (src/scan.mjs) is empty on an archive-only rebuild, so a second copy's agent-*.meta.json is skipped when the copy without it was read first and has no prior row",
  },
  "copy-order-ownership": {
    copyOrderOnly: true,
    columns: ["files.own_first", "files.own_last", "records.file_id", "requests.file_id", "owner_messages.file_id", "repeats.file_id"],
    reason: "row ownership between copies depends on read order even when all reported figures agree",
  },
  "copy-order-projects-hash": {
    copyOrderOnly: true,
    columns: ["meta.projects_hash"],
    reason: "local projects.json sidecar differs when the shorter local copy is scanned before the mirror",
  },
  "copy-order-root-tie": {
    copyOrderOnly: true,
    columns: ["sessions.root"],
    reason: "equal-length extra roots tie on hash order in COPY_ORDER, and separate temp dirs hash to different root keys",
  },
};

function resolveKnown(names = [], { copyOrder = false } = {}) {
  const columns = new Set();
  const usageGroupings = new Set();
  for (const name of names) {
    const entry = KNOWN_DIFFS[name];
    if (!entry) throw new Error(`unknown parity known diff: ${name}`);
    if (entry.copyOrderOnly && !copyOrder) continue;
    if (entry.rebuildOnly && copyOrder) continue;
    for (const c of entry.columns ?? []) columns.add(c);
    for (const g of entry.usageGroupings ?? []) usageGroupings.add(g);
  }
  return { columns, usageGroupings };
}

function normalizeValue(value, normalize) {
  if (typeof value === "string") return normalize(value);
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, normalize));
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[normalize(k)] = normalizeValue(value[k], normalize);
    return out;
  }
  return value;
}

function canonical(row) {
  return JSON.stringify(normalizeValue(row, (s) => s));
}

function sortRows(rows) {
  return [...rows].sort((a, b) => {
    const ka = canonical(a);
    const kb = canonical(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function isExcluded(table, column, extraExcluded) {
  if (Object.hasOwn(EXCLUDED, table) || extraExcluded.has(table)) return true;
  if (column !== undefined) {
    const key = `${table}.${column}`;
    if (Object.hasOwn(EXCLUDED, key) || extraExcluded.has(key)) return true;
  }
  return false;
}

function quoteIdent(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

// Snapshot every non-excluded table in sqlite_master, replacing file_id values with the stable
// (source, provider, root, path) identity of each file and sorting rows deterministically.
export function snapshotDb(dbPath, { normalize = (s) => s, known = [], copyOrder = false } = {}) {
  const { columns: extraExcluded } = resolveKnown(known, { copyOrder });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const fileKey = (r) => JSON.stringify([r.source ?? "", r.provider ?? "", normalize(r.root ?? ""), normalize(r.path ?? "")]);
    const fileKeyById = new Map();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((r) => r.name);

    if (tables.includes("files")) {
      for (const r of db.prepare("SELECT id, source, provider, root, path FROM files").all()) {
        fileKeyById.set(r.id, fileKey(r));
      }
    }

    const snap = {};
    for (const table of tables) {
      if (isExcluded(table, undefined, extraExcluded)) continue;

      if (table === "meta") {
        const rows = db.prepare("SELECT key, value FROM meta").all()
          .filter((r) => !isExcluded("meta", r.key, extraExcluded))
          .map((r) => {
            if (r.key.startsWith("replay:") && typeof r.value === "string") {
              const entries = JSON.parse(r.value);
              const stripped = entries.map((e) => [
                e[0], normalize(e[1]), normalize(e[2]), ...e.slice(4).map((v) => normalizeValue(v, normalize)),
              ]);
              return { key: normalize(r.key), value: JSON.stringify(stripped) };
            }
            return normalizeValue({ ...r }, normalize);
          });
        snap[table] = sortRows(rows);
        continue;
      }

      if (table === "owner_text") {
        if (copyOrder) continue;
        // Query the FTS5 inverted index itself via a temp fts5vocab table (never writes to main DB).
        // A plain SELECT on an external-content FTS5 table reads owner_messages, not the index.
        db.exec("CREATE VIRTUAL TABLE temp.owner_vocab USING fts5vocab(main, owner_text, instance)");
        try {
          const rows = db.prepare(
            "SELECT m.uuid AS uuid, v.term AS term, v.col AS col, v.offset AS offset FROM temp.owner_vocab v LEFT JOIN owner_messages m ON m.rowid = v.doc",
          ).all().map((r) => normalizeValue({ ...r }, normalize));
          snap[table] = sortRows(rows);
        } finally {
          db.exec("DROP TABLE IF EXISTS temp.owner_vocab");
        }
        continue;
      }

      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all()
        .map((c) => c.name)
        .filter((c) => !isExcluded(table, c, extraExcluded));
      if (!cols.length) continue;

      const selectList = cols.map(quoteIdent).join(", ");
      const rawRows = db.prepare(`SELECT ${selectList} FROM ${quoteIdent(table)}`).all();
      const rows = rawRows.map((raw) => {
        const row = {};
        for (const col of cols) {
          let val = raw[col];
          if (col === "file_id" && fileKeyById.has(val)) {
            val = fileKeyById.get(val);
          } else {
            val = normalizeValue(val, normalize);
          }
          row[col] = val;
        }
        return row;
      });
      snap[table] = sortRows(rows);
    }
    return snap;
  } finally {
    db.close();
  }
}

// Dashboard rows: ignore `scanned` timestamp and SQL rowid ordering of sessions/facts/context.
export function normDash(d) {
  const sessKey = (i) => d.sessions[i]?.id;
  const modKey = (i) => d.models[i];
  const projKey = (i) => d.projects[i];
  const sortStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    today: d.today,
    models: [...d.models].sort(),
    providers: [...d.providers].sort(),
    projects: [...d.projects].sort(),
    types: [...d.types].sort(),
    efforts: d.efforts,
    transcripts: d.transcripts,
    sessions: d.sessions.map((s) => ({ ...s, p: projKey(s.p) })).sort((a, b) => sortStr(a.id, b.id)),
    facts: d.facts.map((f) => [sessKey(f[0]), f[1], f[2], modKey(f[3]), ...f.slice(4)]).sort((a, b) => sortStr(JSON.stringify(a), JSON.stringify(b))),
    subagents: d.subagents.map((a) => ({ ...a, s: sessKey(a.s), type: d.types[a.type] })).sort((a, b) => sortStr(JSON.stringify(a), JSON.stringify(b))),
    context: d.context.map((x) => [sessKey(x[0]), x[1], modKey(x[2]), ...x.slice(3)]).sort((a, b) => sortStr(JSON.stringify(a), JSON.stringify(b))),
    edges: d.edges,
    points: d.points,
  };
}

function dataWindow(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n, MIN(day) AS first, MAX(day) AS last FROM requests").get();
    return row;
  } finally {
    db.close();
  }
}

export async function snapshotUsage(config, { since, until, groupings = USAGE_GROUPINGS, normalize = (s) => s } = {}) {
  const win = dataWindow(config.database);
  const from = since ?? win.first ?? undefined;
  const to = until ?? win.last ?? undefined;
  const out = {};
  for (const by of groupings) {
    let text = "";
    const options = { json: true, by };
    if (from !== undefined) options.since = from;
    if (to !== undefined) options.until = to;
    await usageCommand({ config, options, out: { write: (chunk) => { text += chunk; } } });
    out[by] = normalizeValue(JSON.parse(text), normalize);
  }
  const firstReport = Object.values(out)[0];
  if (win.n > 0 && firstReport && (firstReport.total?.q ?? 0) === 0) {
    assert.fail(`usage --json returned no rows for a database with ${win.n} requests (window ${from}..${to})`);
  }
  return out;
}

// Copy data/ into a throwaway temp dir with timestamps preserved, without usage.db (-wal, -shm,
// locks) or host transcripts, then scan from the archive alone so changed host files cannot hide
// drift. Each extra root gets an empty folder of its own and keeps its key and label: the scan
// reads the titles of roots without a path in another order. remotes points inside the copy.
export async function rebuildFromArchive(configOrPath) {
  const config = typeof configOrPath === "string" ? loadConfig(configOrPath) : configOrPath;
  const dir = mkdtempSync(join(tmpdir(), "llmtop-rebuild-"));
  try {
    const data = join(dir, "data");
    cpSync(config.data, data, { recursive: true, preserveTimestamps: true });
    for (const name of ["usage.db", "usage.db-wal", "usage.db-shm", "usage.db.tmp", "usage.db.tmp-wal", "usage.db.tmp-shm", "write.lock", "usage.db.lock"]) {
      rmSync(join(data, name), { force: true });
    }

    const providers = {};
    for (const [name, p] of Object.entries(config.providers ?? {})) {
      const empty = join(dir, "empty", name);
      mkdirSync(empty, { recursive: true });
      providers[name] = {
        transcripts: empty,
        roots: (p.roots ?? []).map((r) => {
          const path = join(dir, "empty", "roots", r.key, name);
          mkdirSync(path, { recursive: true });
          return { ...r, path };
        }),
      };
    }

    const prices = join(dir, "prices.md");
    if (config.prices && existsSync(config.prices)) {
      cpSync(config.prices, prices, { preserveTimestamps: true });
    } else {
      writeFileSync(prices, "");
    }

    const rebuildConfig = {
      ...config,
      providers,
      data,
      archive: join(data, "archive"),
      remotes: join(data, "remotes"),
      database: join(data, "usage.db"),
      prices,
    };
    await scan(rebuildConfig);
    return {
      dir,
      config: rebuildConfig,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function stripKnownUsage(usage, excludedGroupings) {
  if (!excludedGroupings.size) return usage;
  const out = {};
  for (const [k, v] of Object.entries(usage)) {
    if (!excludedGroupings.has(k)) out[k] = v;
  }
  return out;
}

export function compareSnapshots(a, b, label = "parity", { known = [], copyOrder = false } = {}) {
  const { usageGroupings } = resolveKnown(known, { copyOrder });
  assert.deepEqual(a.db, b.db, `${label}: database tables differ`);
  assert.deepEqual(
    stripKnownUsage(a.usage, usageGroupings),
    stripKnownUsage(b.usage, usageGroupings),
    `${label}: usage --json differs`,
  );
}

export async function assertRebuildParity(configOrPath, {
  normalize = (s) => s,
  since,
  until,
  groupings = USAGE_GROUPINGS,
  known = [],
  label = "rebuild parity",
} = {}) {
  const config = typeof configOrPath === "string" ? loadConfig(configOrPath) : configOrPath;
  const inc = {
    db: snapshotDb(config.database, { normalize, known }),
    usage: await snapshotUsage(config, { since, until, groupings, normalize }),
  };
  const rebuilt = await rebuildFromArchive(config);
  try {
    const full = {
      db: snapshotDb(rebuilt.config.database, { normalize, known }),
      usage: await snapshotUsage(rebuilt.config, { since, until, groupings, normalize }),
    };
    compareSnapshots(inc, full, label, { known });
    return { inc, full };
  } finally {
    rebuilt.cleanup();
  }
}

export function replaceDir(dir, tag = "<HOME>") {
  if (!dir) return (s) => s;
  return (s) => (typeof s === "string" ? s.replaceAll(dir, tag) : s);
}

// Run named steps that add copies of a session in the given order and in the opposite order on
// fresh homes. Each home is checked against its own archive rebuild, then the two normalized
// snapshots are compared with each other.
export async function assertCopyOrderParity({
  makeHome,
  steps,
  scan: runScan,
  configOf = (home) => (typeof home.config === "function" ? home.config() : home.config),
  normalize = (s) => s,
  since,
  until,
  groupings = USAGE_GROUPINGS,
  known = [],
  label = "copy order parity",
}) {
  const runOrder = async (orderedSteps, orderName) => {
    const home = makeHome();
    try {
      for (const [, apply] of orderedSteps) {
        await apply(home);
        await runScan(home);
      }
      const raw = configOf(home);
      const cfg = typeof raw === "string" ? loadConfig(raw) : raw;
      const normHome = (s) => normalize(replaceDir(home.dir)(s), home);
      await assertRebuildParity(cfg, {
        normalize: normHome,
        since,
        until,
        groupings,
        known,
        label: `${label} (${orderName})`,
      });
      return {
        db: snapshotDb(cfg.database, { normalize: normHome, known, copyOrder: true }),
        usage: await snapshotUsage(cfg, { since, until, groupings, normalize: normHome }),
      };
    } finally {
      if (home.dir) rmSync(home.dir, { recursive: true, force: true });
    }
  };

  const forwardNames = steps.map(([n]) => n).join(" -> ");
  const reverseSteps = [...steps].reverse();
  const reverseNames = reverseSteps.map(([n]) => n).join(" -> ");
  const forward = await runOrder(steps, forwardNames);
  const reverse = await runOrder(reverseSteps, reverseNames);
  compareSnapshots(forward, reverse, `${label} (${forwardNames} vs ${reverseNames})`, { known, copyOrder: true });
  return { forward, reverse };
}
