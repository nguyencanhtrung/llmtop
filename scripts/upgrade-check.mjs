// Upgrade check (CI): the latest npm release builds archive + database from the synthetic demo transcripts, then the
// checkout scans that data dir and must report the same `usage --json` as a data dir it builds fresh. Everything lives
// in one temp folder with HOME pointed into it, so no real transcripts are read. Usage: node scripts/upgrade-check.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "llmtop-upgrade-"));
const env = { ...process.env, HOME: join(tmp, "home"), TZ: "UTC", XDG_CONFIG_HOME: join(tmp, "home", ".config") };
delete env.LLMTOP_DATA;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, cwd: tmp, ...opts });
  if (r.status !== 0) throw new Error(`${[cmd, ...args].join(" ")} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function config(name) {
  const path = join(tmp, `${name}.config.json`);
  const providers = { claude: { transcripts: "src/projects" }, codex: { transcripts: "src/codex/sessions" }, agy: { transcripts: "src/agy" } };
  writeFileSync(path, JSON.stringify({ providers, data: `data-${name}`, timeZone: "UTC" }));
  return { ...env, LLMTOP_CONFIG: path };
}

const checkout = (cfg, ...args) => run(process.execPath, [join(ROOT, "bin", "llmtop.mjs"), ...args], { env: cfg });
// The demo spans 70 days back from today; 400 days covers it with room to spare.
const GROUPS = ["day", "model", "provider", "project", "effort", "tool", "subagent"];
const usage = (cfg) => Object.fromEntries(GROUPS.map((by) => [by, JSON.parse(checkout(cfg, "usage", "--days", "400", "--by", by, "--json"))]));

try {
  run(process.execPath, [join(ROOT, "test", "fixtures", "demo.mjs"), "--out", join(tmp, "src")]);

  run("npm", ["install", "--prefix", join(tmp, "npm"), "--no-audit", "--no-fund", "--loglevel=error", "llmtop@latest"], { env: process.env });
  const published = join(tmp, "npm", "node_modules", "llmtop", "bin", "llmtop.mjs");
  const version = run(process.execPath, [published, "--version"]).trim();

  const a = config("upgraded");
  run(process.execPath, [published, "scan"], { env: a });
  checkout(a, "scan");
  const upgraded = usage(a);

  const b = config("fresh");
  checkout(b, "scan");
  const fresh = usage(b);

  if (!fresh.day.total.q) throw new Error("usage returned no rows; the demo data was not read");
  if (!isDeepStrictEqual(upgraded, fresh)) {
    for (const by of GROUPS) if (!isDeepStrictEqual(upgraded[by], fresh[by])) {
      console.error(`--by ${by} differs\nupgraded: ${JSON.stringify(upgraded[by])}\nfresh:    ${JSON.stringify(fresh[by])}`);
    }
    throw new Error(`data built by llmtop ${version} and upgraded reports different totals than a fresh build`);
  }
  console.log(`upgrade check passed: llmtop ${version} -> checkout, usage --json equal for --by ${GROUPS.join(", ")}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
