import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const fileFor = (config) => join(config.data, "machine-scan-errors.json");

export function readMachineScanErrors(config) {
  try {
    const raw = JSON.parse(readFileSync(fileFor(config), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([name, error]) => /^[a-z0-9][a-z0-9._-]*$/.test(name) && typeof error === "string" && error));
  } catch {
    return {};
  }
}

export function writeMachineScanErrors(config, errors) {
  const saved = Object.fromEntries(errors.map(({ machine, error }) => [machine, error]));
  const file = fileFor(config);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(saved, null, 2)}\n`);
  renameSync(tmp, file);
}

export function clearMachineScanError(config, name) {
  const saved = readMachineScanErrors(config);
  if (!Object.hasOwn(saved, name)) return;
  delete saved[name];
  const file = fileFor(config);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(saved, null, 2)}\n`);
  renameSync(tmp, file);
}
