import { linkSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { archiveLines, MIRROR_LINE_MAX, readArchiveVersion } from "./archive.mjs";
import { isMirrorGeneration } from "./mirror-path.mjs";

// Preserve files that disappeared from the source. Rsync writes into an empty
// generation and uses --link-dest to reuse unchanged files without changing them.
export function retainMissing(previous, stage) {
  if (!lstatSync(previous, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(previous, { withFileTypes: true })) {
    const source = join(previous, entry.name);
    const target = join(stage, entry.name);
    const present = lstatSync(target, { throwIfNoEntry: false });
    if (entry.isDirectory()) {
      if (present && !present.isDirectory()) throw new Error(`mirror file conflicts with a retained directory: ${target}`);
      if (!present) mkdirSync(target);
      retainMissing(source, target);
    } else if (entry.isFile() && !present) {
      linkSync(source, target);
    } else if (entry.isFile() && !present.isFile()) {
      throw new Error(`mirror directory conflicts with a retained file: ${target}`);
    }
  }
}

export async function validateMirror(stage, previous) {
  readArchiveVersion(stage, true);
  async function walk(dir, oldDir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const old = oldDir && join(oldDir, entry.name);
      if (entry.isDirectory()) {
        await walk(file, old && lstatSync(old, { throwIfNoEntry: false })?.isDirectory() ? old : null);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl.zst")) {
        const stat = lstatSync(file);
        const oldStat = old && lstatSync(old, { throwIfNoEntry: false });
        if (oldStat?.isFile() && stat.dev === oldStat.dev && stat.ino === oldStat.ino) continue;
        for await (const _ of archiveLines(file, 1, MIRROR_LINE_MAX)) {
          // Drain the decoder before making any part of this generation visible.
        }
      } else if (!entry.isFile()) {
        throw new Error(`mirror contains a non-regular file: ${file}`);
      }
    }
  }
  // Legacy mirrors were published before validation. Validate their files
  // even when rsync reuses them on the first pull with this version.
  const trusted = isMirrorGeneration(basename(previous));
  await walk(stage, trusted ? previous : null);
}

// Run under the pull and writer locks. A killed pull can leave an unused
// generation; it is safe to remove it after resolving the current pointer.
export function pruneMirrorGenerations(dir, current, previous) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isMirrorGeneration(entry.name)) continue;
    const candidate = join(dir, entry.name);
    if (candidate !== current && candidate !== previous) rmSync(candidate, { recursive: true, force: true });
  }
}
