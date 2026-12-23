import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Bump when the schema changes: an older database is then rebuilt from the archive; a newer one is refused.
export const SCHEMA_VERSION = 25;

const SCHEMA = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE files(id INTEGER PRIMARY KEY, source TEXT NOT NULL DEFAULT 'local', provider TEXT, root TEXT NOT NULL DEFAULT '', path TEXT, kind TEXT, session_id TEXT, agent_id TEXT,
  generation INTEGER DEFAULT 0, offset INTEGER DEFAULT 0, lines INTEGER DEFAULT 0, head_hash TEXT,
  archive_size INTEGER DEFAULT 0, first_ts TEXT, own_first TEXT, own_last TEXT, cwd TEXT, live INTEGER DEFAULT 1,
  ctime_ms REAL, mirror_fingerprint TEXT,
  UNIQUE(source, provider, root, path));
CREATE TABLE records(uuid TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, type TEXT, ts TEXT);
CREATE INDEX files_session ON files(session_id);
CREATE INDEX records_file ON records(file_id);
CREATE TABLE requests(message_id TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, session_id TEXT, agent_id TEXT,
  ts TEXT, day TEXT, hour INTEGER, model TEXT, family TEXT, effort TEXT, is_sub INTEGER,
  input INTEGER, output INTEGER, thinking INTEGER, cache_read INTEGER, cache_write INTEGER, cache_write_1h INTEGER,
  rebuild TEXT, rebuild_gap INTEGER, rebuild_extra REAL);
CREATE INDEX requests_session ON requests(session_id);
CREATE INDEX requests_day ON requests(day);
CREATE INDEX requests_file ON requests(file_id);
CREATE TABLE repeats(file_id INTEGER, message_id TEXT, PRIMARY KEY(file_id, message_id));
CREATE TABLE owner_messages(uuid TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, session_id TEXT, ts TEXT,
  kind TEXT, text TEXT);
CREATE INDEX owner_messages_session ON owner_messages(session_id);
CREATE INDEX owner_messages_file ON owner_messages(file_id);
CREATE VIRTUAL TABLE owner_text USING fts5(text, content='owner_messages', content_rowid='rowid',
  tokenize="unicode61 remove_diacritics 2");
CREATE TRIGGER owner_messages_ai AFTER INSERT ON owner_messages BEGIN
  INSERT INTO owner_text(rowid, text) VALUES (new.rowid, new.text); END;
CREATE TRIGGER owner_messages_ad AFTER DELETE ON owner_messages BEGIN
  INSERT INTO owner_text(owner_text, rowid, text) VALUES ('delete', old.rowid, old.text); END;
CREATE TABLE tool_calls(id TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, session_id TEXT, agent_id TEXT,
  ts TEXT, name TEXT, model TEXT, is_error INTEGER);
CREATE INDEX tool_calls_session ON tool_calls(session_id);
CREATE INDEX tool_calls_file ON tool_calls(file_id);
CREATE TABLE skills(id TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, session_id TEXT, ts TEXT, name TEXT, via TEXT,
  source TEXT, is_error INTEGER DEFAULT 0);
CREATE INDEX skills_session ON skills(session_id);
CREATE INDEX skills_file ON skills(file_id);
CREATE TABLE subagents(agent_id TEXT PRIMARY KEY, session_id TEXT, type TEXT, tool_use_id TEXT);
CREATE TABLE file_meta(file_id INTEGER PRIMARY KEY, parent_session_id TEXT, subagent_type TEXT, tool_use_id TEXT,
  api_ms INTEGER, tool_ms INTEGER, lines_added INTEGER, lines_removed INTEGER, repo_url TEXT, target_paths TEXT,
  parser_state TEXT);
CREATE TABLE compactions(uuid TEXT PRIMARY KEY, file_id INTEGER, line INTEGER, session_id TEXT, agent_id TEXT, ts TEXT,
  trigger TEXT, pre_tokens INTEGER, post_tokens INTEGER, duration_ms INTEGER);
CREATE INDEX compactions_session ON compactions(session_id);
CREATE INDEX compactions_file ON compactions(file_id);
CREATE TABLE cost_states(file_id INTEGER, line INTEGER, session_id TEXT, start_ms INTEGER, cost REAL,
  incomplete INTEGER, api_ms INTEGER, tool_ms INTEGER, lines_added INTEGER, lines_removed INTEGER,
  model_usage TEXT, PRIMARY KEY(file_id, line));
CREATE TABLE titles(file_id INTEGER, line INTEGER, session_id TEXT, kind TEXT, title TEXT, ts_ms INTEGER, PRIMARY KEY(file_id, line));
CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'local', root TEXT NOT NULL DEFAULT '', provider TEXT, slug TEXT, cwd TEXT, project TEXT, project_id TEXT, title TEXT, sdk_title INTEGER, first_ts TEXT,
  last_ts TEXT, cost REAL, cost_incomplete INTEGER, cost_estimated INTEGER, price_check TEXT, api_ms INTEGER, tool_ms INTEGER,
  lines_added INTEGER, lines_removed INTEGER, carried_from TEXT,
  model_cost TEXT, model_tokens TEXT);
`;

// A transcript held by several sources (this machine and mirrors of others) or by several roots of one is one transcript.
// Which copy stands for it, as an ORDER BY over files: the one with most lines, then this machine's, then by machine name,
// then an extra root's before the first root's (a tool may have copied it there). It depends on the data alone, never on
// which copy a scan read first.
export const COPY_ORDER = "lines DESC, source <> 'local', source, root = '', root, path";

// Tables holding rows ingested from one transcript file; used when a file starts a new generation.
export const FILE_TABLES = ["records", "requests", "repeats", "owner_messages", "tool_calls", "skills", "compactions", "cost_states", "titles", "file_meta"];

function configureDb(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -64000;
  `);
}

function upgradeInPlace(db) {
  const cols = db.prepare("PRAGMA table_info(files)").all();
  if (!cols.some((c) => c.name === "ctime_ms")) db.exec("ALTER TABLE files ADD COLUMN ctime_ms REAL");
  if (!cols.some((c) => c.name === "mirror_fingerprint")) db.exec("ALTER TABLE files ADD COLUMN mirror_fingerprint TEXT");
  const fmCols = db.prepare("PRAGMA table_info(file_meta)").all();
  if (!fmCols.some((c) => c.name === "parser_state")) db.exec("ALTER TABLE file_meta ADD COLUMN parser_state TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS requests_file ON requests(file_id);
    CREATE INDEX IF NOT EXISTS tool_calls_file ON tool_calls(file_id);
    CREATE INDEX IF NOT EXISTS skills_file ON skills(file_id);
    CREATE INDEX IF NOT EXISTS compactions_file ON compactions(file_id);
    CREATE INDEX IF NOT EXISTS owner_messages_file ON owner_messages(file_id);
  `);
}

// How long a connection waits for another one's lock, such as a newer llmtop's checkpoint, before failing.
const BUSY_MS = 5000;

// Errors that mean "no readable version": SQLITE_ERROR (no meta table), SQLITE_CORRUPT, SQLITE_NOTADB.
const UNREADABLE = [1, 11, 26];

// The schema a database was built with, or undefined when its version cannot be read. PRAGMA user_version comes
// from the file header, so it reads even when a newer schema does not parse here: a newer one is returned without
// touching the schema. Otherwise the meta table must read too, so a corrupt database is rebuilt; user_version wins
// when set, and 0 means a database made before it was set, whose version is only in meta. No meta table, a corrupt
// file, not a database or a bad value give undefined. Any other error, such as SQLITE_BUSY or an I/O error, is thrown:
// a locked database must not pass for an old one.
function schemaOf(db) {
  try {
    const user = db.prepare("PRAGMA user_version").get().user_version;
    if (user > SCHEMA_VERSION) return user;
    const v = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value);
    if (user !== 0) return user;
    return Number.isInteger(v) ? v : undefined;
  } catch (err) {
    if (UNREADABLE.includes(err.errcode & 0xff)) return undefined;
    throw err;
  }
}

// readDb and openDb errors carry a stable code: LLMTOP_DB_OLDER (older or unreadable: a scan rebuilds it),
// LLMTOP_DB_NEWER (refused) or LLMTOP_DB_MISSING (no database yet).
function dbError(code, message) {
  return Object.assign(new Error(message), { code });
}

// The schema of the file at path, read without writing to it; null when there is no file.
function probe(path) {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
  try {
    return schemaOf(db);
  } finally {
    db.close();
  }
}

function refuseNewer(version) {
  if (version > SCHEMA_VERSION) throw dbError("LLMTOP_DB_NEWER", `the database was built by a newer llmtop (schema ${version}); update llmtop`);
}

function createSchema(db) {
  try {
    db.exec(SCHEMA);
  } catch (err) {
    if (/no such module: fts5/.test(err.message)) throw new Error(`Node ${process.version} has no SQLite FTS5 module: use Node 22.18+ or 24+`);
    throw err;
  }
  db.prepare("INSERT INTO meta(key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

// One rebuild at a time: SQLite's write lock on `<db>.lock`, held until release and dropped by the OS when its holder
// dies. BEGIN IMMEDIATE takes it in one step, so of several racers exactly one wins. The file itself stays; a file that
// is not a database, such as an old pid file, cannot be held by anyone and is emptied. Returns the release function.
function takeLock(lock) {
  for (let emptied = false; ; emptied = true) {
    const l = new DatabaseSync(lock);
    try {
      l.exec("BEGIN IMMEDIATE");
      return () => l.isOpen && l.close();
    } catch (err) {
      l.close();
      const code = err.errcode & 0xff;
      if (code === 5 || code === 6) throw new Error(`another llmtop is rebuilding the database (${lock}); try again when it finishes`);
      if (code !== 26 || emptied) throw err;
      truncateSync(lock);
    }
  }
}

const removeDb = (path) => {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
};

// Opens a database at the current schema for writing, or returns null when it has changed since it was checked.
function inPlace(path) {
  const db = new DatabaseSync(path, { timeout: BUSY_MS });
  try {
    const version = schemaOf(db);
    if (version !== SCHEMA_VERSION) {
      db.close();
      refuseNewer(version);
      return null;
    }
    configureDb(db);
    upgradeInPlace(db);
    // A current database made before user_version was set gets it here; while another connection holds the write
    // lock past the busy timeout, a later scan sets it instead.
    if (db.prepare("PRAGMA user_version").get().user_version === 0) {
      try {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      } catch (err) {
        if (![5, 6].includes(err.errcode & 0xff)) throw err;
      }
    }
  } catch (err) {
    if (db.isOpen) db.close();
    throw err;
  }
  return { db, finish: () => db.close(), abort: () => db.close() };
}

// Makes a new database one transaction and each transaction of the scan a savepoint in it, which still rolls back on its
// own. A commit per transcript wrote the same index pages again each time, over ten times the size of the database.
function groupSteps(db) {
  const exec = db.exec.bind(db);
  const nested = { BEGIN: "SAVEPOINT step", COMMIT: "RELEASE step", ROLLBACK: "ROLLBACK TO step; RELEASE step" };
  exec("BEGIN");
  db.exec = (sql) => exec(Object.hasOwn(nested, sql) ? nested[sql] : sql);
  db.endGroup = () => {
    delete db.exec;
    exec("COMMIT");
  };
}

// Opens the database for a scan as { db, finish(), abort() }. A database at the current schema opens in place.
// A missing or older one is built in `<db>.tmp` under the lock: finish() renames it over the database, so readers see
// the previous file until the scan is done, and abort() drops it. A newer database is refused and left untouched.
// `fresh` builds a current one anew the same way.
export function openDb(path, { fresh = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const check = () => {
    const version = probe(path);
    refuseNewer(version);
    return !fresh && version === SCHEMA_VERSION;
  };
  const current = check() && inPlace(path);
  if (current) return current;
  const release = takeLock(`${path}.lock`);
  const tmp = `${path}.tmp`;
  let db;
  const close = () => db?.isOpen && db.close();
  const drop = () => {
    try {
      close();
      removeDb(tmp);
    } finally {
      release();
    }
  };
  try {
    // Another process may have finished a rebuild while this one checked.
    const current = check() && inPlace(path);
    if (current) {
      release();
      return current;
    }
    removeDb(tmp);
    db = new DatabaseSync(tmp);
    configureDb(db);
    // A crash drops this file (see removeDb above), so nothing in it needs to reach the disk before finish() syncs it once.
    db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
    createSchema(db);
    groupSteps(db);
  } catch (err) {
    drop();
    throw err;
  }
  return {
    db,
    finish() {
      try {
        db.endGroup();
        db.exec("PRAGMA journal_mode = WAL");
        close();
        const fd = openSync(tmp, "r+");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        for (const f of [`${tmp}-wal`, `${tmp}-shm`, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
        renameSync(tmp, path);
      } catch (err) {
        drop();
        throw err;
      }
      release();
    },
    abort: drop,
  };
}

// For commands that only read: the database must exist at the current schema.
export function readDb(path) {
  if (!existsSync(path)) throw dbError("LLMTOP_DB_MISSING", "no database yet: run `llmtop scan` first");
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
  let version;
  try {
    version = schemaOf(db);
  } catch (err) {
    db.close();
    throw err;
  }
  if (version !== SCHEMA_VERSION) {
    db.close();
    refuseNewer(version);
    throw dbError("LLMTOP_DB_OLDER", "the database predates this version of the tool: run `llmtop scan` to rebuild it");
  }
  return db;
}

export function transaction(db, fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
