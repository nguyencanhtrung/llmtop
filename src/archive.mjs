// The archive mirrors a provider's transcripts folder: each transcript as zstd frames appended in
// order, so line numbers never change, and every other session-folder file copied as is.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants as fsConstants, createReadStream, existsSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { constants, createZstdDecompress, zstdCompressSync } from "node:zlib";
import { mirrorArchiveRoot } from "./mirror-path.mjs";

export const HEAD_BYTES = 4096;
const BLOCK = 64 * 1024 * 1024;
// The longest line read from a machine's mirror: a file that decompresses to more without a newline is that machine's error.
export const MIRROR_LINE_MAX = BLOCK;

// Format of the archive layout, kept in archive/VERSION. Bump it on any layout change; older archives must stay readable.
// 3: the transcripts of a provider's extra folders (config `roots`) sit under roots/<key>/<provider>/.
export const ARCHIVE_VERSION = 3;

const ROOT_KEY = /^[0-9a-f]{12}$/;
// The archive folder of an extra root, named after its path so that roots never share a file; "" is the first root,
// `transcripts`, kept at the top as before.
export const rootKey = (path) => createHash("sha256").update(path).digest("hex").slice(0, 12);
export const rootArchive = (archiveDir, key) => (key ? join(archiveDir, "roots", key) : archiveDir);

// Keys of the extra roots an archive holds, including ones no longer configured.
export function archivedRoots(archiveDir) {
  const dir = join(archiveDir, "roots");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && ROOT_KEY.test(e.name)).map((e) => e.name).sort();
}

// The text of a regular file, null when it is missing, unreadable or anything else. A mirror holds what another machine
// sent, so a link in it is never followed: it could name any file on this machine.
export function readRegular(path) {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

// The format a VERSION file states, 0 when it is missing or empty; throws for one written by a newer llmtop or one
// that holds no version. Writes nothing. `mirror` reads a machine's mirror, where only a regular file counts.
export function readArchiveVersion(archiveDir, mirror = false) {
  const file = join(archiveDir, "VERSION");
  const text = (mirror ? readRegular(file) ?? "" : existsSync(file) ? readFileSync(file, "utf8") : "").trim();
  if (!text) return 0;
  if (!/^\d+$/.test(text)) throw new Error(`${file} does not hold an archive format version: ${JSON.stringify(text.slice(0, 40))}`);
  const version = Number(text);
  if (version > ARCHIVE_VERSION) throw new Error(`${file}: the archive was written by a newer llmtop (format ${version}, this one reads up to ${ARCHIVE_VERSION}); update llmtop`);
  return version;
}

// Refuse an archive written by a newer llmtop; mark one without VERSION (any archive before it is format 1) or
// with an older version as the current format. An empty file counts as missing, so a reader that catches a write
// half done rewrites the same bytes.
export function checkArchiveVersion(archiveDir) {
  if (readArchiveVersion(archiveDir) === ARCHIVE_VERSION) return ARCHIVE_VERSION;
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(join(archiveDir, "VERSION"), `${ARCHIVE_VERSION}\n`);
  return ARCHIVE_VERSION;
}

// Only the published generation is visible to scan. Keep a broken pointer in
// the source list so scan reports it without removing the machine's indexed history.
export function remoteArchives(config) {
  return Object.keys(config.machines ?? {}).flatMap((machine) => {
    try {
      const root = mirrorArchiveRoot(join(config.remotes, machine));
      return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? [{ machine, root }] : [];
    } catch (err) {
      return [{ machine, root: null, error: err.message }];
    }
  });
}

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const list = (p) => (isDir(p) ? readdirSync(p, { withFileTypes: true }) : []);

// Current-generation transcripts present in a provider's archive folder, including ones the host has deleted;
// `describe` is the provider's reading of a relative path. In a machine's mirror only real folders and regular files
// are listed, and an unreadable folder throws instead of passing for an empty one.
export function listArchived(archiveRoot, describe, mirror = false, onGeneration) {
  const out = [];
  if (mirror && !lstatSync(archiveRoot, { throwIfNoEntry: false })?.isDirectory()) return out;
  const walk = (dir) => {
    for (const e of mirror ? readdirSync(dir, { withFileTypes: true }) : list(dir)) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (mirror && !e.isFile()) continue;
      else if (e.name.endsWith(".jsonl.zst")) {
        if (/\.g\d+\.jsonl\.zst$/.test(e.name)) {
          if (onGeneration && e.isFile()) {
            const d = describe(relative(archiveRoot, abs).replace(/\.g\d+\.jsonl\.zst$/, ".jsonl"));
            if (d) onGeneration(d);
          }
        } else {
          const d = describe(relative(archiveRoot, abs).slice(0, -".zst".length));
          if (d) out.push(d);
        }
      }
    }
  };
  walk(archiveRoot);
  return out;
}

export const archivePath = (archiveRoot, rel) => join(archiveRoot, `${rel}.zst`);

// The archive file of a files row: in this machine's archive, or in the mirror of the machine its source names.
export const archiveFileOf = (config, { source, provider, root, path }) =>
  archivePath(join(rootArchive(source === "local" ? config.archive : mirrorArchiveRoot(join(config.remotes, source)), root), provider), path);

export function sizeOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

// Runs a read of the host's own files and marks what it throws, so a scan can tell a transcripts folder it cannot read
// from an archive it cannot write. The error's path cannot: a failed read has none, a failed copy names its source.
export function hostRead(fn) {
  try {
    return fn();
  } catch (err) {
    err.hostRead = true;
    throw err;
  }
}

// Bytes of a host transcript.
const readBytes = (path, position, length) => hostRead(() => readRange(path, position, length));
function readRange(path, position, length) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, position + done);
      if (n === 0) break;
      done += n;
    }
    return buf.subarray(0, done);
  } finally {
    closeSync(fd);
  }
}

export const hashHead = (buf) => createHash("sha256").update(buf.subarray(0, HEAD_BYTES)).digest("hex");
export const liveHead = (path, consumed) => hashHead(readBytes(path, 0, Math.min(HEAD_BYTES, consumed)));

// Complete lines after `offset`, in blocks that each end at a newline. An unfinished last line is left.
export function* newChunks(path, offset, size) {
  let pos = offset;
  let block = BLOCK;
  while (pos < size) {
    const buf = readBytes(path, pos, Math.min(block, size - pos));
    const cut = buf.lastIndexOf(10);
    if (cut < 0) {
      if (pos + buf.length >= size) return;
      block *= 2;
      continue;
    }
    const chunk = buf.subarray(0, cut + 1);
    yield chunk;
    pos += chunk.length;
    block = BLOCK;
  }
}

// Level 3: about half of gzip's size on transcripts heavy with base64 images, and over ten times faster to write.
export function appendChunk(path, chunk, { intentPath, archiveRoot } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const frame = zstdCompressSync(chunk, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
  if (!intentPath) {
    appendFileSync(path, frame);
    return statSync(path).size;
  }

  // The caller holds the data directory's writer lock. Publish the intent before
  // appending, so recovery can distinguish a partial write from archive corruption.
  const file = archiveRelative(archiveRoot, path);
  if (existsSync(intentPath)) throw new Error("an archive append is still pending");
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW);
  try {
    const { identity, size: start } = appendFileState(fd);
    const length = frame.length;
    const prefix = frame.subarray(0, 16).toString("hex");
    const sha256 = createHash("sha256").update(frame).digest("hex");
    const tmp = `${intentPath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ file, identity, start, length, prefix, sha256 }), { mode: 0o600 });
    renameSync(tmp, intentPath);
    appendFileSync(fd, frame);
    unlinkSync(intentPath);
    return start + length;
  } finally {
    closeSync(fd);
  }
}

export const appendIntentPath = (config) => join(config.data, "append.pending");

function archiveRelative(root, path) {
  const file = relative(root, path);
  if (!file.endsWith(".jsonl.zst") || file === ".." || file.startsWith(`..${sep}`) || isAbsolute(file)) {
    throw new Error("pending append path must name a transcript inside the local archive");
  }
  return file;
}

function appendFileState(fd) {
  const stat = fstatSync(fd, { bigint: true });
  const size = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(size)) throw new Error("pending append must name a regular archive file");
  return { identity: `${stat.dev}:${stat.ino}`, size };
}

// Called under the writer lock before reading or appending to the archive.
// Keep a fully written frame for the usual replay. Discard only bytes that
// belong to an interrupted append with a verified target and prefix.
export async function recoverPendingAppend(config) {
  const intentPath = appendIntentPath(config);
  let raw;
  try {
    raw = readFileSync(intentPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  let pending;
  try {
    pending = JSON.parse(raw);
  } catch {
    throw new Error("invalid pending archive append");
  }
  const { file, identity, start, length, prefix, sha256 } = pending ?? {};
  const end = start + length;
  if (typeof file !== "string" || typeof identity !== "string" || !/^\d+:\d+$/.test(identity) ||
      !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(end) ||
      typeof prefix !== "string" || !/^(?:[\da-f]{2}){1,16}$/.test(prefix) || prefix.length !== Math.min(length, 16) * 2 ||
      typeof sha256 !== "string" || !/^[\da-f]{64}$/.test(sha256)) {
    throw new Error("invalid pending archive append");
  }
  const path = resolve(config.archive, file);
  if (archiveRelative(config.archive, path) !== file) throw new Error("invalid pending archive path");
  const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
  try {
    const actual = appendFileState(fd);
    if (actual.identity !== identity || actual.size < start || actual.size > end) {
      throw new Error(`archive ${path} does not match its pending append`);
    }
    if (actual.size === end) {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(path, { fd, autoClose: false, start, end: end - 1 })) hash.update(bytes);
      if (hash.digest("hex") !== sha256) throw new Error(`archive ${path} failed its pending append checksum`);
    } else if (actual.size > start) {
      const bytes = Buffer.alloc(Math.min(actual.size - start, prefix.length / 2));
      if (readSync(fd, bytes, 0, bytes.length, start) !== bytes.length || !prefix.startsWith(bytes.toString("hex"))) {
        throw new Error(`archive ${path} does not match its pending append prefix`);
      }
      ftruncateSync(fd, start);
    }
    unlinkSync(intentPath);
  } finally {
    closeSync(fd);
  }
}

// hashHead of an archive file's first `consumed` decompressed bytes, as the scan records it for a file read from the archive.
export async function archiveHead(path, consumed, maxLine = 0) {
  const want = Math.min(HEAD_BYTES, consumed);
  const head = [];
  let bytes = 0;
  for await (const l of archiveLines(path, 1, maxLine)) {
    head.push(Buffer.from(`${l.text}\n`));
    bytes += l.bytes;
    if (bytes >= want) break;
  }
  return hashHead(Buffer.concat(head).subarray(0, want));
}

// Move the current archive copy aside as the next free generation; returns its number.
export function rotate(path) {
  const stem = path.slice(0, -".jsonl.zst".length);
  let n = 1;
  while (existsSync(`${stem}.g${n}.jsonl.zst`)) n++;
  renameSync(path, `${stem}.g${n}.jsonl.zst`);
  return n;
}

// Lines of an archive file, numbered from 1, as { line, text, bytes } including the LF in bytes when present.
// Node's decoder stops at the end of a frame, so each frame is read from where the one before it ended.
// `maxLine` (0: no limit) stops at a line of more bytes before it is held in memory, give or take one decoded chunk.
export async function* archiveLines(path, from = 1, maxLine = 0) {
  const size = statSync(path).size;
  let n = 0;
  let open = 0;
  let ended = true;
  for (let start = 0; start < size; ) {
    let got = 0;
    const input = createReadStream(path, { start });
    const unzip = createZstdDecompress();
    const lines = maxLine ? new Transform({
      transform(chunk, _encoding, done) {
        const cut = chunk.lastIndexOf(10);
        open = cut < 0 ? open + chunk.length : chunk.length - cut - 1;
        ended = chunk[chunk.length - 1] === 10;
        got += chunk.length;
        done(open > maxLine ? new Error(`archive ${path} has a line over ${maxLine} bytes`) : null, chunk);
      },
    }) : null;
    input.on("error", (err) => unzip.destroy(err));
    input.pipe(unzip);
    if (lines) {
      unzip.on("error", (err) => lines.destroy(err));
      unzip.pipe(lines);
    }
    try {
      // Split on the same byte as the host reader. Decode whole lines so
      // UTF-8 characters split across chunks stay intact.
      const parts = [];
      for await (const chunk of lines ?? unzip) {
        let begin = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, begin)) {
          if (++n >= from) {
            let line = chunk.subarray(begin, end);
            if (parts.length) {
              parts.push(line);
              line = Buffer.concat(parts);
              parts.length = 0;
            }
            yield { line: n, text: line.toString("utf8"), bytes: line.length + 1 };
          }
          begin = end + 1;
        }
        if (begin < chunk.length && n + 1 >= from) parts.push(chunk.subarray(begin));
      }
      if (parts.length) {
        const line = Buffer.concat(parts);
        yield { line: ++n, text: line.toString("utf8"), bytes: line.length };
      }
    } finally {
      input.destroy();
      unzip.destroy();
      lines?.destroy();
    }
    if (!unzip.bytesWritten) throw new Error(`archive ${path} has bytes that are not a zstd frame at ${start}`);
    // Every frame of a mirror holds whole lines: one that gives nothing, or stops inside a line, was cut short. Not every
    // Node reports that itself.
    if (lines && (!got || !ended)) throw new Error(`archive ${path} ends in the middle of a frame`);
    start += unzip.bytesWritten;
  }
}

export async function readLine(path, wanted) {
  for await (const { line, text } of archiveLines(path, wanted)) if (line === wanted) return text;
  return null;
}

// Copy a non-transcript session file when its size or modification time changed.
export function copyOther(src, dest) {
  const s = hostRead(() => statSync(src));
  const d = existsSync(dest) ? statSync(dest) : null;
  if (d && d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 1) return false;
  // In blocks through our own descriptors, unlike copyFileSync, so a failed read of the source is told from a failed write.
  const from = hostRead(() => openSync(src, "r"));
  try {
    const buf = Buffer.allocUnsafe(Math.min(Math.max(s.size, 1), 1024 * 1024));
    const read = () => hostRead(() => readSync(from, buf, 0, buf.length, null));
    // Written beside the copy and renamed over it, so a source that fails halfway leaves the earlier copy whole.
    // One short name of our own (the writer lock allows one copy at a time): a suffix could name another archived file or
    // pass the length limit.
    const tmp = join(dirname(dest), ".llmtop-copy.tmp");
    mkdirSync(dirname(dest), { recursive: true });
    rmSync(tmp, { force: true });
    const to = openSync(tmp, "wx", s.mode & 0o777);
    try {
      try {
        fchmodSync(to, s.mode & 0o777);
      } catch (err) {
        if (err.code !== "EPERM") throw err; // a share without Unix modes, which copyFileSync lets pass too
      }
      for (let n; (n = read()) > 0;) {
        for (let at = 0; at < n;) at += writeSync(to, buf, at, n - at);
      }
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    } finally {
      closeSync(to);
    }
    renameSync(tmp, dest);
  } finally {
    closeSync(from);
  }
  utimesSync(dest, s.atimeMs / 1000, s.mtimeMs / 1000);
  return true;
}

