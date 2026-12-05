import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MIRROR_POINTER = "archive.current";
export const MIRROR_PREFIX = "mirror-";
export const isMirrorGeneration = (name) => /^mirror-[a-zA-Z0-9]{6}$/.test(name);

// The pointer is created locally. A broken pointer must never look like an
// empty mirror to the scanner, which would remove the machine from the index.
export function mirrorArchiveRoot(dir) {
  const marker = join(dir, MIRROR_POINTER);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat) return join(dir, "archive");
  if (!stat.isFile() || stat.size > 32) throw new Error(`invalid mirror pointer: ${marker}`);
  const name = readFileSync(marker, "utf8").trim();
  if (!isMirrorGeneration(name)) throw new Error(`invalid mirror pointer: ${marker}`);
  const archive = join(dir, name);
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`mirror generation missing or invalid: ${archive}`);
  return archive;
}
