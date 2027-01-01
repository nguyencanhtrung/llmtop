import { createHash } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, createReadStream, existsSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { appendChunk, appendIntentPath, archivedRoots, archiveHead, archiveLines, archivePath, hashHead, HEAD_BYTES, hostRead, listArchived, liveHead, MIRROR_LINE_MAX, newChunks, readArchiveVersion, recoverPendingAppend, remoteArchives, rootArchive, rotate, sizeOf, copyOther, checkArchiveVersion } from "./archive.mjs";
import { COPY_ORDER, FILE_TABLES, openDb, transaction } from "./db.mjs";
import { derive } from "./derive.mjs";
import { withLock } from "./lock.mjs";
import { writeMachineScanErrors } from "./machine-errors.mjs";
import { isMirrorGeneration } from "./mirror-path.mjs";
import { priceReport, readPrices } from "./prices.mjs";
import { PROVIDERS } from "./providers/index.mjs";

// First timestamp in the opening bytes of a transcript; orders new files so the earlier file owns copied records.
function peekFirstTs(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").match(/"(?:timestamp|created_at)":"([^"]+)"/)?.[1] ?? null;
  } finally {
    closeSync(fd);
  }
}

function lineCount(chunk) {
  let n = 0;
  for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, i + 1)) n++;
  return n;
}

// Lets the server answer other requests, such as the progress, between steps of a long scan.
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

// Hash the new copy and its previously indexed prefix in one pass. A rewrite
// can keep the original opening lines, size and timestamps.
async function mirrorHashes(path, prefixLength) {
  const hash = createHash("sha256");
  let length = 0;
  let prefix = null;
  for await (const chunk of createReadStream(path)) {
    const cut = prefixLength - length;
    if (prefix === null && cut >= 0 && cut <= chunk.length) {
      prefix = hash.copy().update(chunk.subarray(0, cut)).digest("hex");
    }
    hash.update(chunk);
    length += chunk.length;
  }
  return { prefix, full: hash.digest("hex") };
}

// onProgress({ reason, step, done, total, bytes, totalBytes }) follows the scan: step "find" opens each transcript to order
// them, "read" ingests them (bytes ingested of totalBytes), "finish" builds the figures. reason is "first" for a new
// database, "rebuild" when a schema change or a removed machine emptied it, "update" otherwise. A new or rebuilt
// database replaces the file only once the scan finished (see openDb).
// Each registered machine's mirrored archive is ingested beside the local one, its rows carrying the machine's name as
// their source. A mirror is another machine's data and may be half copied, damaged or hostile: whatever fails while it
// is read ends that machine's part of this scan and is reported in totals.machineErrors as { machine, error }, once per
// machine. The rows it gave before stay, and this machine and the others are scanned to the end. A failure in this
// machine's own archive still stops the scan.
// A provider's extra roots (`roots` in the config) are read like its first one, each into an archive folder of its own.
// One that is missing or cannot be read is reported in totals.rootErrors as { provider, path, error }, once per root,
// and the scan goes on with what its archive holds. The archive of a root no longer configured is still ingested.
export function scan(config, options = {}) {
  // Lock before listing work or reading offsets. Remote transfers run before this phase.
  return withLock(join(config.data, "write.lock"), async () => {
    const totals = await scanLocked(config, options);
    writeMachineScanErrors(config, totals.machineErrors);
    return totals;
  });
}

async function scanLocked(config, options) {
  checkArchiveVersion(config.archive);
  const had = existsSync(config.database);
  const remotes = remoteArchives(config);
  const providers = Object.entries(config.providers).map(([name, p]) => ({
    ...PROVIDERS[name],
    roots: [{ key: "", path: p.transcripts }, ...(p.roots ?? [])].map(({ key, path }) => ({ key, path, archive: join(rootArchive(config.archive, key), name) })),
  }));
  for (const p of providers) {
    for (const key of archivedRoots(config.archive)) {
      if (!p.roots.some((r) => r.key === key)) p.roots.push({ key, path: null, archive: join(rootArchive(config.archive, key), p.name) });
    }
  }
  const mirrors = scanMirrors(remotes, providers);
  const input = { providers, remotes, mirrors };
  const store = openDb(config.database);
  let removedSource;
  const omittedSources = new Set();
  // Rows of a machine that is no longer registered, or whose mirror is gone: records are shared between sources,
  // so the database is built anew from the archives that remain.
  const sources = new Set(["local", ...remotes.map((r) => r.machine)]);
  try {
    removedSource = store.db.prepare("SELECT DISTINCT source FROM files").all().some((r) => !sources.has(r.source));
    if (!removedSource && mirrors.published.size) {
      for (const { source, provider, root, path } of store.db.prepare("SELECT source, provider, root, path FROM files WHERE source <> 'local'").iterate()) {
        if (mirrors.published.has(source) && Object.hasOwn(config.providers, provider) && !mirrors.work.has(`${source}:${workKey(provider, root, path)}`)) {
          omittedSources.add(source);
        }
      }
    }
    await recoverPendingAppend(config);
  } catch (err) {
    store.abort();
    throw err;
  }

  async function run(target, discardOnMirrorError = false) {
    let totals;
    try {
      totals = await scanInto(target.db, config, had, input, options);
    } catch (err) {
      target.abort();
      throw err;
    }
    if (discardOnMirrorError && totals.machineErrors.length) target.abort();
    else target.finish();
    return totals;
  }

  if (removedSource) {
    store.abort();
    return run(openDb(config.database, { fresh: true }));
  }

  // Keep new local usage and healthy mirror updates even if another mirror
  // prevents rebuilding ownership after a legacy file was omitted.
  const totals = await run(store);
  if (!omittedSources.size) return totals;
  if (!totals.machineErrors.length) {
    const rebuilt = await run(openDb(config.database, { fresh: true }), true);
    if (!rebuilt.machineErrors.length) return rebuilt;
    totals.machineErrors.push(...rebuilt.machineErrors);
  }
  const { machine, error } = totals.machineErrors[0];
  for (const source of omittedSources) {
    totals.machineErrors.push({ machine: source, error: `index reconciliation is pending (${machine}: ${error})` });
  }
  return totals;
}

const workKey = (provider, root, path) => `${provider}:${root}/${path}`;
const replayPrefix = "replay:";
const copyKey = (provider, { sessionId, agentId }) => replayPrefix + JSON.stringify([provider, sessionId, agentId]);

// The indexed content, independent of file times, liveness and record ownership.
const copySignature = (files) => JSON.stringify(files.map((f) => [
  f.source, f.root, f.path, f.generation, f.offset, f.lines, f.archive_size, f.head_hash,
  f.mirror_fingerprint?.split(":").at(-1),
]));

function scanMirrors(remotes, providers) {
  const work = new Map();
  const errors = [];
  const published = new Set();
  const rewriteFiles = [];
  for (const { machine, root, error } of remotes) {
    try {
      if (error) throw new Error(error);
      readArchiveVersion(root, true);
      const found = [];
      for (const key of ["", ...archivedRoots(root)]) {
        for (const p of providers) {
          const base = { source: machine, remote: true, provider: p.name, root: key, dir: join(rootArchive(root, key), p.name), src: null };
          const remember = (d) => rewriteFiles.push({ ...d, ...base });
          for (const d of listArchived(base.dir, p.describe, true, remember)) found.push({ ...d, ...base });
        }
      }
      for (const d of found) work.set(`${machine}:${workKey(d.provider, d.root, d.rel)}`, d);
      if (isMirrorGeneration(basename(root))) published.add(machine);
    } catch (err) {
      errors.push({ machine, error: err.message });
    }
  }
  return { work, errors, published, rewriteFiles };
}

async function scanInto(db, config, had, { providers, remotes, mirrors }, { onProgress = () => {} }) {
  const appendIntent = { intentPath: appendIntentPath(config), archiveRoot: config.archive };
  const reason = db.prepare("SELECT COUNT(*) n FROM files").get().n ? "update" : had ? "rebuild" : "first";
  // Every request of an empty database gets its day and hour in this time zone, so derive has none to move.
  if (reason !== "update") db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('bucket_tz', ?)").run(config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const mains = new Set(db.prepare("SELECT session_id FROM files WHERE kind = 'main'").all().map((r) => r.session_id));
  const ingesters = new Map(providers.map((p) => [p.name, p.createIngester(db, config.timeZone, (id) => mains.has(id))]));
  const totals = { files: 0, bytes: 0, sessions: 0, records: 0, generations: 0, copied: 0, machineErrors: [...mirrors.errors], rootErrors: [] };
  const sessionsBefore = db.prepare("SELECT COUNT(DISTINCT session_id) n FROM files WHERE kind = 'main' AND lines > 0").get().n;

  const getFile = db.prepare("SELECT * FROM files WHERE source = ? AND provider = ? AND root = ? AND path = ?");
  const addFile = db.prepare("INSERT INTO files(source, provider, root, path, kind, session_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const saveCursor = db.prepare("UPDATE files SET offset = ?, lines = ?, head_hash = ?, archive_size = ?, first_ts = coalesce(first_ts, ?), cwd = coalesce(cwd, ?), live = ?, own_first = ?, own_last = ?, ctime_ms = ?, mirror_fingerprint = ? WHERE id = ?");
  const resetFile = db.prepare("UPDATE files SET generation = generation + 1, offset = 0, lines = 0, head_hash = NULL, archive_size = 0, first_ts = NULL, own_first = NULL, own_last = NULL, cwd = NULL, ctime_ms = NULL, mirror_fingerprint = NULL WHERE id = ?");
  const stampCtime = db.prepare("UPDATE files SET ctime_ms = ? WHERE id = ?");
  const stampMirror = db.prepare("UPDATE files SET ctime_ms = ?, mirror_fingerprint = ? WHERE id = ?");
  const setLive = db.prepare("UPDATE files SET live = ? WHERE id = ?");
  const clear = FILE_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE file_id = ?`));
  const copies = db.prepare(`SELECT * FROM files WHERE id IN (
    SELECT f.id FROM json_each(?) AS p CROSS JOIN files AS f
    WHERE f.source = p.value ->> 0 AND f.provider = ? AND f.root = p.value ->> 1 AND f.path = p.value ->> 2)
    ORDER BY ${COPY_ORDER}`);
  const signatures = db.prepare("SELECT key, value FROM meta WHERE key GLOB 'replay:*'");
  const saveSignature = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
  const dropSignature = db.prepare("DELETE FROM meta WHERE key = ?");
  const saveReplay = db.prepare(`UPDATE files SET kind = ?, session_id = ?, agent_id = ?,
    first_ts = ?, cwd = ?, own_first = ?, own_last = ?, lines = ?, offset = ?, head_hash = ? WHERE id = ?`);

  const rowOf = (d) => getFile.get(d.source, d.provider, d.root, d.rel);
  const fileRow = (d) => rowOf(d) ?? (addFile.run(d.source, d.provider, d.root, d.rel, d.kind, d.sessionId, d.agentId), rowOf(d));

  const badRoots = new Set();
  const failRoot = (provider, root, err) => {
    const id = `${provider}/${root.key}`;
    if (!badRoots.has(id)) totals.rootErrors.push({ provider, path: root.path, error: err.message });
    badRoots.add(id);
  };
  // Runs what reads an extra root's folder: a failed read there is reported and gives `fallback`. The first root's
  // throws, and so does anything else, such as an archive that cannot be written.
  const fromRoot = (provider, root, fallback, fn) => {
    try {
      return fn();
    } catch (err) {
      if (!root.key || !err.hostRead) throw err;
      failRoot(provider, root, err);
      return fallback;
    }
  };

  // Every transcript a provider's host still has or its archive holds, oldest first.
  const hostLists = new Map();
  const work = new Map();
  // Kept generations describe rewrites even when the index is new or a copy
  // appears later. Find them during the archive walk without opening them.
  const rewriteFiles = [...mirrors.rewriteFiles];
  for (const p of providers) {
    for (const root of p.roots) {
      const base = { source: "local", provider: p.name, root: root.key, dir: root.archive, host: root };
      const listed = root.path === null ? { transcripts: [], others: [] } : fromRoot(p.name, root, { transcripts: [], others: [] }, () => hostRead(() => {
        if (root.key) {
          if (!statSync(root.path).isDirectory()) throw new Error("not a folder");
          accessSync(root.path, fsConstants.R_OK | fsConstants.X_OK);
        }
        return p.listHost(root.path);
      }));
      hostLists.set(root, listed);
      const add = (d, src) => {
        const key = workKey(p.name, root.key, d.rel);
        if (!work.has(key)) work.set(key, { ...d, ...base, src });
      };
      for (const d of listed.transcripts) add(d, join(root.path, d.rel));
      const remember = (d) => rewriteFiles.push({ ...d, ...base });
      for (const d of listArchived(root.archive, p.describe, false, remember)) add(d, null);
    }
  }
  // Then what each machine's mirror holds for the providers configured here: read like transcripts the host deleted.
  const failed = new Set(mirrors.errors.map((e) => e.machine));
  const fail = (machine, err, d) => {
    if (!failed.has(machine)) totals.machineErrors.push({ machine, error: d ? `${join(d.provider, d.rel)}: ${err.message}` : err.message });
    failed.add(machine);
  };
  for (const [key, d] of mirrors.work) work.set(key, d);
  for (const d of work.values()) if (d.kind === "main") mains.add(d.sessionId);
  // Each job weighs the bytes it still has to ingest: the archive when it is ahead of the cursor, then the host's new bytes.
  const jobs = [];
  for (const d of work.values()) {
    if (jobs.length % 100 === 0) {
      onProgress({ reason, step: "find", done: jobs.length, total: work.size, bytes: 0, totalBytes: 0 });
      await yieldToLoop();
    }
    if (failed.has(d.source)) continue;
    const row = rowOf(d);
    const arc = archivePath(d.dir, d.rel);
    let stat;
    // An unreadable transcript of an extra root is read as far as the archive holds it.
    let ts = row?.first_ts ?? null;
    if (d.src && !fromRoot(d.provider, d.host, false, () => hostRead(() => {
      accessSync(d.src, fsConstants.R_OK);
      stat = statSync(d.src);
      ts ??= peekFirstTs(d.src);
      return true;
    }))) {
      d.src = null;
      if (!existsSync(arc)) continue;
    }
    try {
      if (!d.src) stat = d.remote ? lstatSync(arc) : statSync(arc);
      if (d.remote && !stat.isFile()) throw new Error("not a regular file");
    } catch (err) {
      if (!d.remote) throw err;
      fail(d.source, err, d);
      continue;
    }
    const arcSize = sizeOf(arc) ?? 0;
    const weight = (arcSize !== (row?.archive_size ?? 0) ? arcSize : 0) + (d.src ? Math.max(0, stat.size - (row?.offset ?? 0)) : 0);
    jobs.push({ d, row, stat, arc, arcSize, ts: ts ?? "~", mtime: stat.mtimeMs, weight });
  }
  // A continuation starts with the same records as the file it continues, so ties go to the file last written first.
  jobs.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.mtime - b.mtime));
  const totalBytes = jobs.reduce((n, j) => n + j.weight, 0);
  let bytes = 0, next = 0;
  const report = (done, extra = 0) => onProgress({ reason, step: "read", done, total: jobs.length, bytes: bytes + extra, totalBytes });

  const dirtyFiles = new Set();
  const dirtySessions = new Set();
  const ctimeUpdates = [];
  const liveUpdates = [];
  const nowMs = Date.now();
  const safeCtime = (ms, refNow = Date.now()) => (ms !== null && (refNow - ms) > 2000 ? ms : null);

  const read = async (done, { d, row, stat, arc, arcSize, weight }) => {
    bytes = next;
    next += weight;

    // Racy-clean fast-path: skip liveHead and newChunks for quiescent live files whose size and ctime match.
    if (row && arcSize === row.archive_size && d.src && row.offset > 0 && stat.size === row.offset && row.ctime_ms !== null && row.ctime_ms === stat.ctimeMs && (nowMs - stat.ctimeMs) > 2000) {
      if (!row.live) liveUpdates.push([1, row.id]);
      if (done % 256 === 0) {
        report(done);
        await yieldToLoop();
      }
      return;
    }

    // Consecutive published mirror generations share unchanged files.
    const mirrorId = d.remote ? `${stat.dev}:${stat.ino}:` : null;
    const sameMirror = d.remote && row?.ctime_ms === stat.mtimeMs && row.mirror_fingerprint?.startsWith(mirrorId);
    if (row && arcSize === row.archive_size && !d.src && (!d.remote || sameMirror)) {
      if (row.live) liveUpdates.push([0, row.id]);
      if (done % 256 === 0) {
        report(done);
        await yieldToLoop();
      }
      return;
    }

    report(done);
    await yieldToLoop();
    let file = row ?? fileRow(d);
    const ingest = ingesters.get(d.provider);
    let firstTs = null;
    let cwd = null;
    let ownFirst = file.own_first;
    let ownLast = file.own_last;
    const take = (line, text) => {
      const r = ingest(file, line, text);
      totals.records += r.added;
      firstTs ??= r.ts ?? null;
      cwd ??= r.cwd ?? null;
      if (r.own && r.ts) {
        if (!ownFirst || r.ts < ownFirst) ownFirst = r.ts;
        if (!ownLast || r.ts > ownLast) ownLast = r.ts;
      }
    };
    // Drops what was ingested from the file and starts it over as a new generation.
    const restart = () => {
      transaction(db, () => {
        for (const c of clear) c.run(file.id);
        resetFile.run(file.id);
      });
      ingest.reset?.(file.id);
      totals.generations++;
      dirtyFiles.add(file.id);
      dirtySessions.add(file.session_id);
      file = rowOf(d);
      firstTs = cwd = ownFirst = ownLast = null;
    };

    const maxLine = d.remote ? MIRROR_LINE_MAX : 0;
    let mirrorFingerprint = null;
    if (d.remote) {
      const previous = file.mirror_fingerprint?.split(":");
      const previousSize = previous ? Number(previous[2]) : file.archive_size;
      const { full, prefix } = await mirrorHashes(arc, previousSize);
      if (file.offset > 0 && (arcSize < previousSize ||
          (previous ? prefix !== previous[3] : (await archiveHead(arc, file.offset, maxLine)) !== file.head_hash))) {
        if (!mirrors.published.has(d.source)) {
          // Only published generations have already passed validation. Keep
          // the old index if a legacy rewrite fails while decoding.
          for await (const _ of archiveLines(arc, 1, maxLine)) { /* validate before clearing rows */ }
        }
        restart();
      }
      mirrorFingerprint = `${mirrorId}${arcSize}:${full}`;
    }

    // The archive is ahead of the cursor when a scan died between the append and the commit,
    // or when the database was rebuilt: ingest what the archive holds beyond the cursor, in batches.
    if (arcSize !== file.archive_size) {
      if (arcSize < file.archive_size) throw new Error(`archive ${arc} is shorter than recorded; refusing to continue`);
      let { offset, lines } = file;
      const head = [];
      let headBytes = 0;
      let batch = 0;
      const curCtime = d.src ? safeCtime(stat.ctimeMs) : d.remote ? stat.mtimeMs : null;
      // What a batch committed stays when a later one fails, so the file and its session count as changed from here on.
      dirtyFiles.add(file.id);
      dirtySessions.add(file.session_id);
      let kept = totals.records;
      db.exec("BEGIN");
      try {
        for await (const l of archiveLines(arc, 1, maxLine)) {
          if (headBytes < HEAD_BYTES) {
            head.push(Buffer.from(`${l.text}\n`));
            headBytes += l.bytes;
          }
          if (l.line <= lines) continue;
          take(l.line, l.text);
          offset += l.bytes;
          lines = l.line;
          if (++batch % 5000 === 0) {
            ingest.flush?.(file.id);
            // A later pull can replace this file before the remaining lines are read.
            // Record which copy supplied this batch while keeping archive_size at the last completed cursor.
            saveCursor.run(offset, lines, hashHead(Buffer.concat(head)), file.archive_size, firstTs, cwd, file.live, ownFirst, ownLast, curCtime, mirrorFingerprint, file.id);
            db.exec("COMMIT");
            kept = totals.records;
            db.exec("BEGIN");
          }
        }
        ingest.flush?.(file.id);
        saveCursor.run(offset, lines, hashHead(Buffer.concat(head)), arcSize, firstTs, cwd, d.src ? 1 : 0, ownFirst, ownLast, curCtime, mirrorFingerprint, file.id);
        db.exec("COMMIT");
      } catch (err) {
        // The lines read since the last commit are dropped with it, and so is what the ingester remembers of the file.
        db.exec("ROLLBACK");
        totals.records = kept;
        ingest.reset?.(file.id);
        throw err;
      }
      file = rowOf(d);
    } else if (d.remote) {
      stampMirror.run(stat.mtimeMs, mirrorFingerprint, file.id);
    }

    if (!d.src) {
      if (file.live) liveUpdates.push([0, file.id]);
      return;
    }
    let curStat;
    try {
      curStat = statSync(d.src);
    } catch {
      return;
    }
    const size = curStat.size;
    const ctimeMs = curStat.ctimeMs;

    // A file that shrank or whose consumed head changed was rewritten: keep the old copy as a generation.
    if (file.offset > 0 && (size < file.offset || liveHead(d.src, file.offset) !== file.head_hash)) {
      if (existsSync(arc)) {
        rotate(arc);
        rewriteFiles.push(d);
      }
      restart();
    }

    let { offset, lines } = file;
    for (const chunk of newChunks(d.src, offset, size)) {
      const archived = appendChunk(arc, chunk, appendIntent);
      const count = lineCount(chunk);
      const text = chunk.toString("utf8");
      const stamped = safeCtime(ctimeMs);
      transaction(db, () => {
        let start = 0;
        for (let i = 0; i < count; i++) {
          const end = text.indexOf("\n", start);
          take(lines + i + 1, text.slice(start, end));
          start = end + 1;
        }
        offset += chunk.length;
        lines += count;
        ingest.flush?.(file.id);
        saveCursor.run(offset, lines, liveHead(d.src, offset), archived, firstTs, cwd, 1, ownFirst, ownLast, stamped, null, file.id);
      });
      totals.bytes += chunk.length;
      dirtyFiles.add(file.id);
      dirtySessions.add(file.session_id);
      report(done, Math.max(0, weight - (size - offset)));
      await yieldToLoop();
    }
    if (offset > file.offset) {
      totals.files++;
    } else if (file.offset > 0) {
      if (!file.live) liveUpdates.push([1, file.id]);
      if (file.ctime_ms !== ctimeMs) {
        const stamped = safeCtime(ctimeMs);
        if (stamped !== null) ctimeUpdates.push([stamped, file.id]);
      }
    }
  };
  for (const [done, job] of jobs.entries()) {
    if (failed.has(job.d.source)) continue;
    try {
      await read(done, job);
    } catch (err) {
      // A failed read of an extra root's file is that root's; an archive failure still stops the scan.
      if (job.d.root && err.hostRead) failRoot(job.d.provider, job.d.host, err);
      else if (!job.d.remote) throw err;
      else fail(job.d.source, err, job.d);
    }
  }
  if (ctimeUpdates.length || liveUpdates.length) {
    transaction(db, () => {
      for (const [ms, id] of ctimeUpdates) stampCtime.run(ms, id);
      for (const args of liveUpdates) setLive.run(...args);
    });
  }

  // Compare the finished cursors before replay, and commit the signature
  // only after derive succeeds. A crash leaves the same work to do next time.
  const stored = new Map(signatures.all().map(({ key, value }) => [key, value]));
  const updates = new Map();
  const rewritten = new Set(rewriteFiles.map((d) => copyKey(d.provider, d)));
  const groups = new Map([...stored.keys(), ...rewritten].map((key) => [key, new Map()]));
  if (groups.size) {
    const jobKey = (source, provider, root, path) => JSON.stringify([source, provider, root, path]);
    const byFile = new Map();
    const addCopy = (key, source, provider, root, path) => {
      const group = groups.get(key);
      if (group) group.set(jobKey(source, provider, root, path), [source, root, path]);
    };
    // An emptied copy may have a kept generation but no current job.
    for (const d of rewriteFiles) addCopy(copyKey(d.provider, d), d.source, d.provider, d.root, d.rel);
    for (const job of jobs) {
      const { d } = job;
      const key = copyKey(d.provider, d);
      if (!groups.has(key)) continue;
      byFile.set(jobKey(d.source, d.provider, d.root, d.rel), job);
      addCopy(key, d.source, d.provider, d.root, d.rel);
    }
    // Failed mirrors did not necessarily contribute jobs. Use the original
    // transcript identity from the path, even for a file reclassified as a subagent.
    const filesOfSource = db.prepare("SELECT provider, root, path FROM files WHERE source = ?");
    for (const source of failed) {
      for (const { provider, root, path } of filesOfSource.all(source)) {
        const d = PROVIDERS[provider]?.describe(path);
        if (d) addCopy(copyKey(provider, d), source, provider, root, path);
      }
    }
    for (const [key, paths] of groups) {
      const [provider] = JSON.parse(key.slice(replayPrefix.length));
      if (!ingesters.has(provider)) {
        updates.set(key, null);
        continue;
      }
      const previous = stored.get(key);
      // Include previous copies so an omitted or unavailable archive is not
      // mistaken for a deletion of its indexed rows.
      if (previous) {
        for (const [source, root, path] of JSON.parse(previous)) addCopy(key, source, provider, root, path);
      }
      const addresses = JSON.stringify([...paths.values()]);
      const group = copies.all(addresses, provider);
      if (group.some((file) => failed.has(file.source))) continue;
      const entries = group.filter((file) => file.lines)
        .map((file) => ({ file, job: byFile.get(jobKey(file.source, file.provider, file.root, file.path)) }));
      if (!rewritten.has(key) || group.length < 2 || !entries.length) {
        if (stored.has(key)) updates.set(key, null);
        continue;
      }
      if (copySignature(group) === previous) continue;
      // A published omission is handled by scanLocked's reconciliation.
      if (entries.some(({ job }) => !job)) continue;
      let current;
      const readCopy = async ({ file, job: { d, arc } }, probe) => {
        current = d;
        const ingest = ingesters.get(d.provider);
        ingest.reset?.(file.id);
        const input = { ...file, kind: d.kind, session_id: d.sessionId, agent_id: d.agentId, cwd: null, lines: 0 };
        let firstTs = null, cwd = null, ownFirst = null, ownLast = null;
        let lines = 0, offset = 0, newest = -Infinity;
        const head = [];
        if (sizeOf(arc) !== file.archive_size) throw new Error("archive size differs from the recorded cursor");
        for await (const { line, text, bytes } of archiveLines(arc, 1, d.remote ? MIRROR_LINE_MAX : 0)) {
          const r = ingest(input, line, text);
          if (probe) {
            if (r.own && r.ts) {
              const ts = Date.parse(r.ts);
              if (ts > newest) newest = ts;
            }
            continue;
          }
          if (offset < HEAD_BYTES) head.push(Buffer.from(`${text}\n`).subarray(0, bytes));
          firstTs ??= r.ts ?? null;
          cwd ??= r.cwd ?? null;
          if (r.own && r.ts) {
            if (!ownFirst || r.ts < ownFirst) ownFirst = r.ts;
            if (!ownLast || r.ts > ownLast) ownLast = r.ts;
          }
          lines = line;
          offset += bytes;
        }
        if (probe) return newest;
        ingest.flush?.(file.id);
        saveReplay.run(d.kind, d.sessionId, d.agentId, firstTs, cwd, ownFirst, ownLast, lines, offset, hashHead(Buffer.concat(head)), file.id);
      };
      db.exec("BEGIN");
      try {
        for (const { file } of entries) for (const c of clear) c.run(file.id);
        // Measure each copy's newest own record before any sibling can claim it.
        // Stable sorting preserves COPY_ORDER for ties.
        if (entries.length > 1) {
          for (const entry of entries) {
            db.exec("SAVEPOINT copy_order");
            entry.newest = await readCopy(entry, true);
            db.exec("ROLLBACK TO copy_order; RELEASE copy_order");
          }
          entries.sort((a, b) => b.newest - a.newest);
        }
        for (const entry of entries) await readCopy(entry, false);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        if (!current) throw err;
        if (current.remote) fail(current.source, err, current);
        else failRoot(current.provider, current.host, err);
        continue;
      }
      for (const { file, job: { d } } of entries) {
        dirtyFiles.add(file.id);
        dirtySessions.add(file.session_id);
        dirtySessions.add(d.sessionId);
      }
      updates.set(key, copySignature(copies.all(addresses, provider)));
    }
  }
  onProgress({ reason, step: "finish", done: jobs.length, total: jobs.length, bytes: totalBytes, totalBytes });
  await yieldToLoop();

  // Other session-folder files; the subagent meta files among them give each subagent its type.
  const active = new Set(jobs.map((j) => `${j.d.source}:${j.d.provider}`));
  const copied = new Set();
  const copiedMeta = new Set();
  for (const p of providers) {
    for (const root of p.roots) {
      for (const rel of hostLists.get(root).others) {
        const key = workKey(p.name, root.key, rel);
        if (copied.has(key)) continue;
        copied.add(key);
        if (fromRoot(p.name, root, false, () => copyOther(join(root.path, rel), join(root.archive, rel)))) {
          totals.copied++;
          copiedMeta.add(key);
        }
      }
      if (p.syncMeta && root.path !== null && active.has(`local:${p.name}`)) totals.copied += fromRoot(p.name, root, 0, () => p.syncMeta(root.path, root.archive)) ?? 0;
    }
  }
  const existingSubs = new Map(db.prepare("SELECT agent_id, type, tool_use_id FROM subagents").all().map((s) => [s.agent_id, s]));
  const putSub = db.prepare("INSERT OR REPLACE INTO subagents(agent_id, session_id, type, tool_use_id) VALUES (?, ?, ?, ?)");
  const subUpdates = [];
  for (const { d, row } of jobs) {
    if (d.kind !== "sub" || failed.has(d.source)) continue;
    const known = existingSubs.get(d.agentId);
    const metaRel = workKey(d.provider, d.root, d.rel.replace(/\.jsonl$/, ".meta.json"));
    const changed = !row || dirtyFiles.has(row.id) || copiedMeta.has(metaRel);
    // Until both values are known, every copy is asked: an earlier scan may have missed the one that has them.
    if (known?.type && known.tool_use_id && !changed) continue;
    const meta = PROVIDERS[d.provider].subagentMeta?.(d.dir, d);
    if (!meta) continue;
    // A value one copy lacks never clears what another gave, and a copy that did not change only fills in what is missing.
    const old = { type: known?.type || null, toolUseId: known?.tool_use_id || null };
    const [first, second] = changed ? [meta, old] : [old, meta];
    const type = first.type ?? second.type, toolUseId = first.toolUseId ?? second.toolUseId;
    if (known && type === known.type && toolUseId === known.tool_use_id) continue;
    subUpdates.push([d.agentId, d.sessionId, type, toolUseId]);
    existingSubs.set(d.agentId, { type, tool_use_id: toolUseId });
    dirtySessions.add(d.sessionId);
  }
  if (subUpdates.length) {
    transaction(db, () => {
      for (const args of subUpdates) putSub.run(...args);
    });
  }
  // Each root's index or summaries, the one to trust most last: a root no longer configured may hold outdated names.
  const metaDirs = (p, machine, root) => (machine === "local"
    ? [...p.roots.filter((r) => r.path === null), ...p.roots.filter((r) => r.path !== null).reverse()].map((r) => r.archive)
    : [...archivedRoots(root), ""].map((key) => join(rootArchive(root, key), p.name)));
  for (const { machine, root } of [{ machine: "local", root: config.archive }, ...remotes]) {
    for (const p of providers) {
      if (!active.has(`${machine}:${p.name}`) || failed.has(machine)) continue;
      try {
        const d = p.postScan?.(db, metaDirs(p, machine, root), machine);
        if (d) for (const s of d) dirtySessions.add(s);
      } catch (err) {
        if (machine === "local") throw err;
        fail(machine, err);
      }
    }
  }

  derive(db, config, { dirtySessions, full: reason !== "update", failedSources: failed });
  if (updates.size) transaction(db, () => {
    for (const [key, value] of updates) {
      if (value === null) dropSignature.run(key);
      else saveSignature.run(key, value);
    }
  });
  const sessionsAfter = db.prepare("SELECT COUNT(DISTINCT session_id) n FROM files WHERE kind = 'main' AND lines > 0").get().n;
  totals.sessions = sessionsAfter - sessionsBefore;
  totals.prices = { report: priceReport(db), errors: readPrices(config).errors };
  return totals;
}

// What a scan added and the price check's misses, one line each; errors are reported apart.
export function scanReport(t) {
  const fresh = t.files + t.records + t.copied + t.generations === 0;
  const lines = [fresh ? "nothing new" : `added ${t.files} transcript files, ${t.bytes} bytes, ${t.sessions} sessions, ${t.records} records; copied ${t.copied} other files${t.generations ? `; ${t.generations} rewritten files kept as generations` : ""}`];
  for (const m of t.prices.report.filter((x) => x.misses.length)) lines.push(`price check: ${m.model} misses the price table by more than 1% in ${m.misses.length} of ${m.checked} sessions, first on ${m.since}; see \`prices\``);
  return { lines, errors: scanErrors(t) };
}

// What a scan could not read of the extra roots, then the price table's errors, one line each.
export const rootErrorLines = (t) => t.rootErrors.map((e) => `providers.${e.provider}.roots: cannot read ${e.path}: ${e.error}`);
export const scanErrors = (t) => [...rootErrorLines(t), ...t.prices.errors];
