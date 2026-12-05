// Upgrade check (CI): the latest npm release builds archive + database from the synthetic demo transcripts, then the
// checkout scans that data dir (after one new transcript record, as in use after upgrading) and must report the same
// `usage --json` as a data dir it builds fresh. Everything lives
// in one temp folder with HOME pointed into it, so no real transcripts are read. Usage: node scripts/upgrade-check.mjs
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { assistant } from "../test/fixtures/build.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "llmtop-upgrade-"));
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^(LLMTOP_|XDG_)/.test(k) || ["CLAUDE_CONFIG_DIR", "CODEX_HOME"].includes(k)) delete env[k];
Object.assign(env, { HOME: join(tmp, "home"), TZ: "UTC" });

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
const WINDOW = ["--since", "2000-01-01", "--until", "2999-12-31", "--json"];
const GROUPS = ["day", "hour", "model", "provider", "project", "session", "effort", "tool", "skill", "subagent"];
const usage = (cfg) => Object.fromEntries(GROUPS.map((by) => [by, JSON.parse(checkout(cfg, "usage", ...WINDOW, "--by", by))]));

// One more request in an existing Claude Code session, written after the release's scan.
function appendRecord(projects) {
  const slug = readdirSync(projects)[0], file = readdirSync(join(projects, slug)).find((f) => f.endsWith(".jsonl"));
  const rec = assistant(new Date().toISOString(), "msg_upgrade_check", { input_tokens: 1234, output_tokens: 567 },
    { rec: { uuid: "00000000-0000-4000-8000-0000000c4ec4", sessionId: file.replace(/\.jsonl$/, ""), cwd: `/work/${slug.replace(/^-work-/, "")}` } });
  appendFileSync(join(projects, slug, file), JSON.stringify(rec) + "\n");
}

try {
  run(process.execPath, [join(ROOT, "test", "fixtures", "demo.mjs"), "--out", join(tmp, "src")]);

  run("npm", ["install", "--prefix", join(tmp, "npm"), "--no-audit", "--no-fund", "--loglevel=error", "llmtop@latest"],
    { env: { ...process.env, npm_config_cache: join(tmp, "npm-cache") } });
  const published = join(tmp, "npm", "node_modules", "llmtop", "bin", "llmtop.mjs");
  const version = run(process.execPath, [published, "--version"]).trim();

  const a = config("upgraded");
  run(process.execPath, [published, "scan"], { env: a });
  const old = JSON.parse(run(process.execPath, [published, "usage", ...WINDOW], { env: a }));
  if (!old.total.q) throw new Error(`llmtop ${version} read no requests from the demo data`);
  // Baseline from the checkout, so a deliberate change in how requests are counted does not fail this check.
  const before = config("before");
  checkout(before, "scan");
  const q0 = JSON.parse(checkout(before, "usage", ...WINDOW)).total.q;
  appendRecord(join(tmp, "src", "projects"));
  checkout(a, "scan");
  const upgraded = usage(a);

  const b = config("fresh");
  checkout(b, "scan");
  const fresh = usage(b);

  if (fresh.day.total.q !== q0 + 1) throw new Error(`fresh build has ${fresh.day.total.q} requests, expected ${q0} + 1`);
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
