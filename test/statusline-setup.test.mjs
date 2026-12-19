import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { restoreStatusLine, setupStatusLine } from "../src/statusline-setup.mjs";
import { startCommand } from "../src/process.mjs";
import { uninstallCommand } from "../src/uninstall.mjs";
import { updateCommand } from "../src/update.mjs";

const BIN = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "bin", "llmtop.mjs");
const OURS = { type: "command", command: "llmtop statusline" };

function sink() {
  let text = "";
  return { isTTY: false, write: (c) => { text += String(c); }, toString: () => text };
}

// An isolated world: HOME, CLAUDE_CONFIG_DIR, LLMTOP_CONFIG, LLMTOP_DATA and npm's global prefix are all inside one temp folder.
function world({ settings, claude = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-sl-"));
  const home = join(dir, "home");
  const claudeDir = join(dir, "claude");
  mkdirSync(home);
  if (claude) mkdirSync(claudeDir);
  const file = join(claudeDir, "settings.json");
  if (settings !== undefined) writeFileSync(file, typeof settings === "string" ? settings : `${JSON.stringify(settings, null, 2)}\n`);
  const configPath = join(dir, "llmtop.json");
  const data = join(dir, "data");
  const env = { HOME: home, CLAUDE_CONFIG_DIR: claudeDir, LLMTOP_CONFIG: configPath, LLMTOP_DATA: data, npm_config_prefix: join(dir, "npm-global") };
  const config = () => loadConfig(configPath, env);
  const saved = () => JSON.parse(readFileSync(configPath, "utf8"));
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const backups = () => readdirSync(claudeDir).filter((n) => n.startsWith("settings.json.llmtop-backup"));
  return { dir, home, claudeDir, file, configPath, env, config, saved, read, backups };
}

const setup = (w, opts = {}) => {
  const out = sink();
  const err = sink();
  return setupStatusLine({ config: w.config(), env: w.env, home: w.home, out, err, ...opts }).then((r) => ({ ...r, out: out.toString(), err: err.toString() }));
};

test("no Claude config folder: nothing read, asked or written", async () => {
  const w = world({ claude: false });
  let asked = 0;
  const r = await setup(w, { ask: async () => { asked++; return "y"; } });
  assert.equal(r.status, "no-folder");
  assert.equal(asked, 0);
  assert.equal(r.out + r.err, "");
  assert.equal(existsSync(w.claudeDir), false);
  assert.equal(existsSync(w.configPath), false);
  const flagged = await setup(w, { flag: "yes" });
  assert.equal(flagged.status, "no-folder");
  assert.equal(existsSync(w.claudeDir), false);
  assert.equal(existsSync(w.configPath), false);
});

test("no statusLine: prompt shows (none) -> llmtop statusline; yes writes it", async () => {
  const w = world({ settings: { theme: "dark" } });
  const prompts = [];
  const r = await setup(w, { ask: async (p) => { prompts.push(p); return "y"; } });
  assert.equal(r.status, "applied");
  assert.match(r.out + prompts.join(""), /\(none\) -> llmtop statusline/);
  assert.deepEqual(w.read(), { theme: "dark", statusLine: OURS });
  assert.equal(w.saved().claudeStatusLine.original, null);
});

test("declining is remembered and never asked again", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  const before = readFileSync(w.file, "utf8");
  const r1 = await setup(w, { ask: async () => "n" });
  assert.equal(r1.status, "declined");
  assert.equal(readFileSync(w.file, "utf8"), before);
  assert.equal(w.saved().claudeStatusLine.state, "declined");
  let asked = 0;
  const r2 = await setup(w, { ask: async () => { asked++; return "y"; } });
  assert.equal(asked, 0);
  assert.equal(r2.status, "declined");
  assert.equal(readFileSync(w.file, "utf8"), before);
  // an empty answer (Enter or closed input) is not remembered
  const w2 = world({ settings: {} });
  await setup(w2, { ask: async () => "" });
  assert.equal(existsSync(w2.configPath) && w2.saved().claudeStatusLine !== undefined, false);
});

test("existing command is stored verbatim; settings holds only llmtop statusline", async () => {
  const original = { type: "command", command: "bash \"$(ls -d /p/plugins/cache/x/x/4.7.0/hooks/s.sh)\" 'a b' $(date)", padding: 2 };
  const w = world({ settings: { statusLine: original, other: 1 } });
  const raw = readFileSync(w.file, "utf8");
  const r = await setup(w, { ask: async () => "y" });
  assert.equal(r.status, "applied");
  assert.deepEqual(w.read(), { statusLine: OURS, other: 1 });
  assert.deepEqual(w.saved().claudeStatusLine.original, original);
  assert.equal(w.backups().length, 1);
  assert.equal(readFileSync(join(w.claudeDir, w.backups()[0]), "utf8"), raw);
  assert.match(r.out, /llmtop uninstall|restore/);
});

const runStatusline = (w, input) => spawnSync(process.execPath, [BIN, "statusline"], { input, env: { ...process.env, ...w.env } });
const statuslineJson = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: 9999999999 } } });

for (const [name, command, expected] of [
  ["double quotes", "printf '%s' \"a  b\"", "a  b"],
  ["single quotes", "printf '%s' 'it'\\''s'", "it's"],
  ["command substitution", "printf '%s' \"$(printf sub)\"", "sub"],
  ["spaces in path", "sh \"$PWD/dir with space/s.sh\"", "spaced"],
  ["pinned plugin version path", "sh /PLUGIN/cache/name/name/4.7.0/hooks/s.sh", "pinned"],
]) {
  test(`llmtop statusline runs the stored original byte for byte: ${name}`, async () => {
    const w = world({ settings: {} });
    let cmd = command;
    if (name === "spaces in path") {
      mkdirSync(join(w.dir, "cwd", "dir with space"), { recursive: true });
      writeFileSync(join(w.dir, "cwd", "dir with space", "s.sh"), "printf spaced");
    }
    if (name === "pinned plugin version path") {
      const d = join(w.dir, "plugins", "cache", "name", "name", "4.7.0", "hooks");
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "s.sh"), "printf pinned");
      cmd = command.replace("/PLUGIN", join(w.dir, "plugins"));
    }
    writeFileSync(w.file, JSON.stringify({ statusLine: { type: "command", command: cmd } }));
    await setup(w, { ask: async () => "y" });
    const r = spawnSync(process.execPath, [BIN, "statusline"], { input: statuslineJson, env: { ...process.env, ...w.env }, cwd: existsSync(join(w.dir, "cwd")) ? join(w.dir, "cwd") : w.dir });
    assert.equal(r.stdout.toString(), expected);
  });
}

test("the stored original gets the same stdin and raw bytes reach the terminal", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "printf '\\377\\000'; cat | wc -c | tr -d ' '" } } });
  await setup(w, { ask: async () => "y" });
  const r = runStatusline(w, statuslineJson);
  assert.deepEqual([...r.stdout], [0xff, 0x00, ...Buffer.from(`${statuslineJson.length}\n`)]);
  assert.equal(JSON.parse(readFileSync(join(w.dir, "data", "quota", "claude.json"), "utf8")).groups[0].windows[0].usedPercent, 40);
});

test("a change to settings.json while the prompt is open aborts the write", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo a" } } });
  const r = await setup(w, { ask: async () => { writeFileSync(w.file, JSON.stringify({ statusLine: { type: "command", command: "echo b" } })); return "y"; } });
  assert.equal(r.status, "aborted");
  assert.match(r.err, /changed/);
  assert.equal(w.read().statusLine.command, "echo b");
  assert.equal(w.backups().length, 0);
  assert.equal(existsSync(w.configPath), false);
});

test("a symlink retargeted while the prompt is open aborts; a dangling link is refused", async () => {
  const w = world({ settings: undefined });
  mkdirSync(join(w.dir, "dot"));
  const a = join(w.dir, "dot", "a.json");
  const b = join(w.dir, "dot", "b.json");
  writeFileSync(a, "{}");
  writeFileSync(b, "{}");
  symlinkSync(a, w.file);
  const r = await setup(w, { ask: async () => { rmLink(w.file); symlinkSync(b, w.file); return "y"; } });
  assert.equal(r.status, "aborted");
  assert.match(r.err, /changed/);
  assert.equal(readFileSync(a, "utf8"), "{}");
  assert.equal(readFileSync(b, "utf8"), "{}");

  const w2 = world({ settings: undefined });
  symlinkSync(join(w2.dir, "missing.json"), w2.file);
  let asked = 0;
  const d = await setup(w2, { ask: async () => { asked++; return "y"; } });
  assert.equal(d.status, "aborted");
  assert.match(d.err, /dangling|does not exist|missing/);
  assert.equal(asked, 0);
  assert.equal(existsSync(join(w2.dir, "missing.json")), false);
});

function rmLink(p) { spawnSync("rm", [p]); }

test("file mode and symlink are preserved; backup is private and exclusive", async () => {
  const w = world({ settings: undefined });
  mkdirSync(join(w.dir, "dot"));
  const target = join(w.dir, "dot", "real.json");
  writeFileSync(target, `${JSON.stringify({ k: 1 })}\n`);
  chmodSync(target, 0o640);
  symlinkSync(target, w.file);
  const r = await setup(w, { ask: async () => "y" });
  assert.equal(r.status, "applied");
  assert.equal(lstatSync(w.file).isSymbolicLink(), true);
  assert.equal(readlinkSync(w.file), target);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { k: 1, statusLine: OURS });
  const backups = readdirSync(join(w.dir, "dot")).filter((n) => n.includes("llmtop-backup"));
  assert.equal(backups.length, 1);
  assert.equal(statSync(join(w.dir, "dot", backups[0])).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(w.dir, "dot")).filter((n) => n.endsWith(".tmp")), []);
});

test("an existing backup name is never overwritten", async () => {
  const w = world({ settings: { a: 1 } });
  // same folder, two runs: first applied, uninstall, apply again -> two distinct backups
  await setup(w, { ask: async () => "y" });
  await restoreStatusLine({ config: w.config(), out: sink(), err: sink() });
  await setup(w, { ask: async () => "y" });
  assert.equal(w.backups().length >= 2, true);
  assert.equal(new Set(w.backups()).size, w.backups().length);
});

test("without a TTY and without the flag nothing changes and the hint has no command text", async () => {
  const secret = "echo SECRET-TOKEN-123";
  const w = world({ settings: { statusLine: { type: "command", command: secret } } });
  const before = readFileSync(w.file, "utf8");
  const r = await setup(w, {});
  assert.equal(r.status, "skipped");
  assert.equal(readFileSync(w.file, "utf8"), before);
  assert.equal(existsSync(w.configPath), false);
  assert.doesNotMatch(r.out + r.err, /SECRET-TOKEN/);
  assert.match(r.out + r.err, /--statusline yes/);
});

test("the step's flag applies without a TTY, printing no command text; flag no declines", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo SECRET-TOKEN-123" } } });
  const r = await setup(w, { flag: "yes" });
  assert.equal(r.status, "applied");
  assert.doesNotMatch(r.out + r.err, /SECRET-TOKEN/);
  assert.deepEqual(w.read().statusLine, OURS);
  const w2 = world({ settings: {} });
  assert.equal((await setup(w2, { flag: "no" })).status, "declined");
  assert.equal(w2.saved().claudeStatusLine.state, "declined");
  assert.deepEqual(w2.read(), {});
});

test("generic --yes on start and update does not apply the step", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  const before = readFileSync(w.file, "utf8");
  const out = sink();
  out.isTTY = true;
  const asked = [];
  await startCommand({ config: w.config(), options: { yes: true, port: 0 }, out, err: sink(), deps: { env: w.env, home: w.home, ask: async (p) => { asked.push(p); return "y"; }, findRunningServers: () => ({ servers: [] }), startBackgroundServer: async () => ({ ok: true, pid: 1, port: 1, logPath: "x" }) } });
  assert.equal(readFileSync(w.file, "utf8"), before);
  assert.equal(asked.some((p) => /statusLine/i.test(p)), false);

  const calls = [];
  await updateCommand({
    config: w.config(),
    options: { yes: true, force: true },
    out: sink(),
    err: sink(),
    deps: {
      env: w.env,
      currentVersion: "0.0.1",
      fetchLatestVersion: async () => "0.0.2",
      detectInstallMode: () => ({ mode: "global", packageManager: "npm" }),
      findRunningServers: () => ({ servers: [] }),
      runPackageManager: () => ({ ok: true }),
      rescan: () => ({ ok: true }),
      setupStatusLine: (args) => { calls.push(args); return { ok: true, stdout: "", stderr: "" }; },
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].flag, undefined);
});

test("update runs the step in the new binary, passing only the step's flag", async () => {
  const w = world({ settings: {} });
  const calls = [];
  const deps = {
    env: w.env,
    currentVersion: "0.0.1",
    fetchLatestVersion: async () => "0.0.2",
    detectInstallMode: () => ({ mode: "global", packageManager: "npm" }),
    findRunningServers: () => ({ servers: [] }),
    runPackageManager: () => ({ ok: true }),
    rescan: () => ({ ok: true }),
    setupStatusLine: (args) => { calls.push(args); return { ok: true, stdout: "step output\n", stderr: "" }; },
  };
  const out = sink();
  await updateCommand({ config: w.config(), options: { statusline: "yes" }, out, err: sink(), deps });
  assert.equal(calls[0].flag, "yes");
  assert.match(out.toString(), /step output/);
});

test("a second run is a no-op; another shape is left alone with a message", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  await setup(w, { ask: async () => "y" });
  const after = readFileSync(w.file, "utf8");
  const cfg = readFileSync(w.configPath, "utf8");
  let asked = 0;
  const again = await setup(w, { ask: async () => { asked++; return "y"; }, flag: "yes" });
  assert.equal(again.status, "already");
  assert.equal(asked, 0);
  assert.equal(readFileSync(w.file, "utf8"), after);
  assert.equal(readFileSync(w.configPath, "utf8"), cfg);
  assert.equal(w.backups().length, 1);

  const shaped = world({ settings: { statusLine: { type: "static", text: "hi" } } });
  const raw = readFileSync(shaped.file, "utf8");
  const r = await setup(shaped, { ask: async () => "y" });
  assert.equal(r.status, "other-shape");
  assert.match(r.err + r.out, /not a command|left alone/);
  assert.equal(readFileSync(shaped.file, "utf8"), raw);
  const noCmd = world({ settings: { statusLine: { type: "command", command: 5 } } });
  assert.equal((await setup(noCmd, { ask: async () => "y" })).status, "other-shape");
});

test("a statusLine already running llmtop statusline is treated as set up", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "llmtop statusline --then 'bash x.sh'" } } });
  const raw = readFileSync(w.file, "utf8");
  const r = await setup(w, { ask: async () => "y" });
  assert.equal(r.status, "already");
  assert.equal(readFileSync(w.file, "utf8"), raw);
});

test("uninstall restores the original object exactly", async () => {
  const original = { type: "command", command: "bash 'x y' $(date)", padding: 1, extra: { n: [1, 2] } };
  const w = world({ settings: { keep: true, statusLine: original } });
  await setup(w, { ask: async () => "y" });
  const out = sink();
  const r = await restoreStatusLine({ config: w.config(), out, err: sink() });
  assert.equal(r.status, "restored");
  assert.deepEqual(w.read(), { keep: true, statusLine: original });
  assert.equal(w.saved().claudeStatusLine, undefined);

  const none = world({ settings: { keep: true } });
  await setup(none, { ask: async () => "y" });
  await restoreStatusLine({ config: none.config(), out: sink(), err: sink() });
  assert.deepEqual(none.read(), { keep: true });
});

test("uninstall leaves a drifted settings.json alone and says why", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  await setup(w, { ask: async () => "y" });
  writeFileSync(w.file, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
  const out = sink();
  const r = await restoreStatusLine({ config: w.config(), out, err: sink() });
  assert.equal(r.status, "drifted");
  assert.equal(w.read().statusLine.command, "mine");
  assert.match(out.toString(), /changed since|no longer/);
  assert.match(out.toString(), /backup/);
});

test("uninstall reports a failure instead of staying silent", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  await setup(w, { ask: async () => "y" });
  writeFileSync(w.file, "{ not json");
  const err = sink();
  const r = await restoreStatusLine({ config: w.config(), out: sink(), err });
  assert.equal(r.status, "error");
  assert.match(err.toString(), /settings\.json/);
});

test("uninstallCommand restores before purging the config", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  await setup(w, { ask: async () => "y" });
  const out = sink();
  const code = await uninstallCommand({
    config: w.config(),
    options: { yes: true, purge: true },
    out,
    err: sink(),
    deps: { env: w.env, home: w.home, detectInstallMode: () => ({ mode: "local", root: "/x" }), findRunningServers: () => ({ servers: [], staleState: false }), hasGlobalPackage: () => false, rm: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(w.read().statusLine, { type: "command", command: "echo hi" });
});

test("the hidden setup command works end to end in an isolated world", () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { encoding: "utf8", env: { ...process.env, ...w.env }, input: "" });
  const hint = run("setup-statusline");
  assert.equal(hint.status, 0);
  assert.deepEqual(w.read().statusLine, { type: "command", command: "echo hi" });
  assert.doesNotMatch(hint.stdout + hint.stderr, /echo hi/);
  const done = run("setup-statusline", "--statusline", "yes");
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(w.read().statusLine, OURS);
  assert.equal(run("setup-statusline", "--statusline", "maybe").status, 2);
});

test("start in a terminal offers the step and applies a yes", async () => {
  const w = world({ settings: {} });
  const out = sink();
  const asked = [];
  const code = await startCommand({
    config: w.config(),
    options: { port: 0 },
    out,
    err: sink(),
    deps: { env: w.env, home: w.home, ask: async (p) => { asked.push(p); return /Change it/.test(p) ? "y" : "n"; }, findRunningServers: () => ({ servers: [] }), startBackgroundServer: async () => ({ ok: true, pid: 1, port: 2, logPath: "x" }) },
  });
  assert.equal(code, 0);
  assert.equal(asked.some((p) => /Change it/.test(p)), true);
  assert.deepEqual(w.read().statusLine, OURS);
});

// ---- round 2 ----
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { setupStatusLineInstalled } from "../src/update.mjs";
import { claudeDir } from "../src/statusline-setup.mjs";

test("R2: with LLMTOP_TEST set, resolving a Claude dir outside the temp folder throws", () => {
  assert.throws(() => claudeDir({ LLMTOP_TEST: "1" }, "/home/someone"), /refusing/);
  assert.throws(() => claudeDir({ LLMTOP_TEST: "1", CLAUDE_CONFIG_DIR: "/home/someone/.claude" }, "/x"), /refusing/);
  assert.equal(claudeDir({ LLMTOP_TEST: "1", CLAUDE_CONFIG_DIR: join(tmpdir(), "x") }, "/x"), join(tmpdir(), "x"));
  // the suite itself runs isolated
  assert.equal(process.env.LLMTOP_TEST, "1");
  assert.ok(claudeDir(process.env, process.env.HOME).startsWith(tmpdir()));
});

test("R1: start with piped (non-TTY) input answering y changes nothing and prints no command text", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo SECRET-TOKEN-123" } } });
  const before = readFileSync(w.file, "utf8");
  const input = new PassThrough();
  input.end("y\ny\n");
  const out = sink();
  const err = sink();
  await startCommand({ config: w.config(), options: { port: 0 }, out, err, deps: { env: w.env, home: w.home, input, findRunningServers: () => ({ servers: [] }), startBackgroundServer: async () => ({ ok: true, pid: 1, port: 2, logPath: "x" }) } });
  assert.equal(readFileSync(w.file, "utf8"), before);
  assert.doesNotMatch(out.toString() + err.toString(), /SECRET-TOKEN/);
  assert.equal(existsSync(w.configPath), false);
  // and with --yes
  await startCommand({ config: w.config(), options: { port: 0, yes: true }, out, err, deps: { env: w.env, home: w.home, input, findRunningServers: () => ({ servers: [] }), startBackgroundServer: async () => ({ ok: true, pid: 1, port: 2, logPath: "x" }) } });
  assert.equal(readFileSync(w.file, "utf8"), before);
  // the CLI with piped stdin
  const r = spawnSync(process.execPath, [BIN, "setup-statusline"], { input: "y\n", encoding: "utf8", env: { ...process.env, ...w.env } });
  assert.equal(readFileSync(w.file, "utf8"), before);
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-TOKEN/);
});

test("R3: an indirect invocation of llmtop statusline does not run the stored original again", async () => {
  const w = world({ settings: {} });
  const counter = join(w.dir, "counter");
  const script = join(w.dir, "wrap.sh");
  // bounded even without a guard: stops after 3 levels
  writeFileSync(script, `echo x >> "${counter}"\n[ "$(wc -l < "${counter}")" -ge 3 ] && exit 0\nexec env "${process.execPath}" "${BIN}" statusline\n`);
  writeFileSync(w.file, JSON.stringify({ statusLine: { type: "command", command: `sh "${script}"` } }));
  await setup(w, { ask: async () => "y" });
  runStatusline(w, statuslineJson);
  assert.equal(readFileSync(counter, "utf8").trim().split("\n").length, 1);
});

test("R4: a 2,000,000 byte output arrives byte for byte", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "head -c 2000000 /dev/zero | tr '\\0' 'a'" } } });
  await setup(w, { ask: async () => "y" });
  const r = spawnSync(process.execPath, [BIN, "statusline"], { input: statuslineJson, env: { ...process.env, ...w.env }, maxBuffer: 10_000_000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 2_000_000);
  assert.equal(r.stdout.every((b) => b === 0x61), true);
});

test("R4: a failing stored command is reported on stderr", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo partial; exit 3" } } });
  await setup(w, { ask: async () => "y" });
  const r = spawnSync(process.execPath, [BIN, "statusline"], { input: statuslineJson, encoding: "utf8", env: { ...process.env, ...w.env } });
  assert.equal(r.stdout, "partial\n");
  assert.match(r.stderr, /exited with code 3/);
});

test("R5: a Claude dir symlink retargeted during the prompt aborts", async () => {
  const w = world({ claude: false });
  const a = join(w.dir, "a");
  const b = join(w.dir, "b");
  for (const d of [a, b]) { mkdirSync(d); writeFileSync(join(d, "settings.json"), "{}\n"); }
  symlinkSync(a, w.claudeDir);
  const r = await setup(w, { ask: async () => { rmLink(w.claudeDir); symlinkSync(b, w.claudeDir); return "y"; } });
  assert.equal(r.status, "aborted");
  assert.equal(readFileSync(join(a, "settings.json"), "utf8"), "{}\n");
  assert.equal(readFileSync(join(b, "settings.json"), "utf8"), "{}\n");
});

test("R5: settings.json retargeted after install: uninstall does not touch the other file", async () => {
  const w = world({ settings: undefined });
  mkdirSync(join(w.dir, "dot"));
  const a = join(w.dir, "dot", "a.json");
  const b = join(w.dir, "dot", "b.json");
  writeFileSync(a, JSON.stringify({ statusLine: { type: "command", command: "echo hi" } }));
  symlinkSync(a, w.file);
  await setup(w, { ask: async () => "y" });
  writeFileSync(b, JSON.stringify({ statusLine: OURS }));
  rmLink(w.file);
  symlinkSync(b, w.file);
  const braw = readFileSync(b, "utf8");
  const out = sink();
  const r = await restoreStatusLine({ config: w.config(), out, err: sink() });
  assert.equal(r.status, "drifted");
  assert.equal(readFileSync(b, "utf8"), braw);
  assert.deepEqual(JSON.parse(readFileSync(a, "utf8")).statusLine, OURS);
});

test("R6: an invalid unrelated config field keeps the stored original running and uninstall restoring", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "printf kept" } } });
  await setup(w, { ask: async () => "y" });
  const raw = w.saved();
  raw.providers = { nonsense: {} };
  writeFileSync(w.configPath, JSON.stringify(raw));
  assert.equal(runStatusline(w, statuslineJson).stdout.toString(), "kept");
  // This runs the real package removal: never against the npm prefix of this machine.
  assert.ok(w.env.npm_config_prefix.startsWith(w.dir));
  const r = spawnSync(process.execPath, [BIN, "uninstall", "--yes", "--purge"], { encoding: "utf8", env: { ...process.env, ...w.env } });
  assert.deepEqual(w.read().statusLine, { type: "command", command: "printf kept" }, r.stdout + r.stderr);
});

test("R7: a malformed settings.json is reported without parser excerpts", async () => {
  const w = world({ settings: '{"statusLine":{"command":SECRET-TOKEN-123}}' });
  const r = await setup(w, { flag: "yes" });
  assert.equal(r.status, "aborted");
  assert.doesNotMatch(r.out + r.err, /SECRET-TOKEN/);
  assert.match(r.err, /not valid JSON/);
  const w2 = world({ settings: { statusLine: { type: "command", command: "x" } } });
  await setup(w2, { ask: async () => "y" });
  writeFileSync(w2.file, '{"statusLine":{"command":SECRET-TOKEN-123}}');
  const err = sink();
  await restoreStatusLine({ config: w2.config(), out: sink(), err });
  assert.doesNotMatch(err.toString(), /SECRET-TOKEN/);
});

test("R8: configs holding the original are created 0600 under umask 022, with no readable temp file", async () => {
  const old = process.umask(0o022);
  try {
    const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
    await setup(w, { ask: async () => "y" });
    assert.equal(statSync(w.configPath).mode & 0o777, 0o600);
    const w2 = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
    writeFileSync(w2.configPath, "{}", { mode: 0o644 });
    chmodSync(w2.configPath, 0o644);
    await setup(w2, { ask: async () => "y" });
    assert.equal(statSync(w2.configPath).mode & 0o077, 0);
  } finally {
    process.umask(old);
  }
});

test("R9: two concurrent setups leave one intact installation", async () => {
  const original = { type: "command", command: "echo keep" };
  const w = world({ settings: { statusLine: original } });
  const slow = async () => { await sleep(30); return "y"; };
  const [a, b] = await Promise.all([setup(w, { ask: slow }), setup(w, { ask: slow })]);
  assert.deepEqual([a.status, b.status].sort(), ["already", "applied"]);
  assert.deepEqual(w.saved().claudeStatusLine.original, original);
  assert.deepEqual(w.read().statusLine, OURS);
  assert.equal(w.backups().length, 1);
});

test("M1: a backup name collision never overwrites the existing file", async () => {
  const w = world({ settings: { a: 1 } });
  const now = Date.UTC(2026, 0, 2, 3, 4, 5, 6);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const existing = join(w.claudeDir, `settings.json.llmtop-backup-${stamp}`);
  writeFileSync(existing, "SENTINEL");
  const r = await setup(w, { ask: async () => "y", now });
  assert.equal(r.status, "applied");
  assert.equal(readFileSync(existing, "utf8"), "SENTINEL");
  assert.equal(readFileSync(r.backup, "utf8"), '{\n  "a": 1\n}\n');
});

test("M2: the update launcher runs llmtop setup-statusline with the step's flag and the right stdio", () => {
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ cmd, args, stdio: opts.stdio }); return { status: 0, stdout: "", stderr: "" }; };
  setupStatusLineInstalled({ flag: "yes", interactive: true, env: {}, platform: "linux", spawn });
  setupStatusLineInstalled({ interactive: false, env: {}, platform: "linux", spawn });
  assert.deepEqual(calls, [
    { cmd: "llmtop", args: ["setup-statusline", "--statusline", "yes"], stdio: "inherit" },
    { cmd: "llmtop", args: ["setup-statusline"], stdio: "pipe" },
  ]);
});

// ---- round 3 ----
test("R2 (r3): an outer LLMTOP_DATA does not leak into tests", () => {
  const r = spawnSync(process.execPath, ["--import", join(dirname(BIN), "..", "test", "fixtures", "isolate-env.mjs"), "-e", "process.stdout.write(process.env.LLMTOP_DATA ?? '')"], { encoding: "utf8", env: { ...process.env, LLMTOP_DATA: "/outer/leak" } });
  assert.ok(r.stdout.startsWith(tmpdir()), r.stdout);
  assert.notEqual(process.env.LLMTOP_DATA, "/outer/leak");
});

test("R4 (r3): on timeout the whole chained process group is killed and nothing late is printed", async () => {
  const w = world({ settings: {} });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [BIN, "statusline", "--then", "sh -c 'sleep 7; printf late'; :"], { input: statuslineJson, encoding: "utf8", env: { ...process.env, ...w.env } });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /timed out/);
  assert.ok(Date.now() - t0 < 6500, `took ${Date.now() - t0}ms`);
});

test("R9 (r3): a stale decline racing a successful install keeps the install", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo keep" } } });
  const stale = w.config();
  const a = await setup(w, { ask: async () => "y" });
  assert.equal(a.status, "applied");
  const out = sink();
  const b = await setupStatusLine({ config: stale, env: w.env, home: w.home, out, err: sink(), flag: "no" });
  assert.equal(b.status, "already");
  assert.equal(w.saved().claudeStatusLine.state, "installed");
  const c = await setupStatusLine({ config: stale, env: w.env, home: w.home, out, err: sink(), ask: async () => "n" });
  assert.equal(c.status, "already");
  assert.equal(w.saved().claudeStatusLine.state, "installed");
});

test("R9 (r3): the lock is keyed on the config, not on the data folder", async () => {
  const original = { type: "command", command: "echo keep" };
  const w = world({ settings: { statusLine: original } });
  const slow = async () => { await sleep(30); return "y"; };
  const c1 = w.config();
  const c2 = { ...w.config(), data: join(w.dir, "other-data") };
  const run = (config) => setupStatusLine({ config, env: w.env, home: w.home, out: sink(), err: sink(), ask: slow });
  const [a, b] = await Promise.all([run(c1), run(c2)]);
  assert.deepEqual([a.status, b.status].sort(), ["already", "applied"]);
  assert.deepEqual(w.saved().claudeStatusLine.original, original);
});

test("R10: an explicit --then runs inside a chained invocation; the guard only stops the stored original", () => {
  const w = world({ settings: {} });
  const r = spawnSync(process.execPath, [BIN, "statusline", "--then", `"${process.execPath}" "${BIN}" statusline --then "printf kept"`], { input: statuslineJson, encoding: "utf8", env: { ...process.env, ...w.env } });
  assert.equal(r.stdout, "kept");
});

// ---- round 4 ----
test("R9 (r4): a symlinked config and its real target share one lock", async () => {
  const original = { type: "command", command: "echo keep" };
  const w = world({ settings: { statusLine: original } });
  const real = join(w.dir, "real.json");
  writeFileSync(real, "{}\n");
  symlinkSync(real, w.configPath);
  const viaLink = loadConfig(w.configPath, w.env);
  const viaReal = loadConfig(real, w.env);
  const slowNo = async () => { await sleep(60); return "n"; };
  const first = setupStatusLine({ config: viaLink, env: w.env, home: w.home, out: sink(), err: sink(), ask: slowNo });
  await sleep(15);
  const second = setupStatusLine({ config: viaReal, env: w.env, home: w.home, out: sink(), err: sink(), flag: "yes" });
  await Promise.all([first, second]);
  assert.equal(JSON.parse(readFileSync(real, "utf8")).claudeStatusLine.state, "installed");
  assert.deepEqual(JSON.parse(readFileSync(real, "utf8")).claudeStatusLine.original, original);
  assert.deepEqual(w.read().statusLine, OURS);
  const r = await restoreStatusLine({ config: loadConfig(real, w.env), out: sink(), err: sink() });
  assert.equal(r.status, "restored");
  assert.deepEqual(w.read().statusLine, original);
});

// ---- round 5 ----
test("R9 (r5): a config symlink retargeted during the prompt never writes the new target from the old operation", async () => {
  const original = { type: "command", command: "echo keep" };
  const w = world({ settings: { statusLine: original } });
  const x = join(w.dir, "x.json");
  const y = join(w.dir, "y.json");
  writeFileSync(x, "{}\n");
  writeFileSync(y, "{}\n");
  symlinkSync(x, w.configPath);
  const first = setupStatusLine({
    config: loadConfig(w.configPath, w.env), env: w.env, home: w.home, out: sink(), err: sink(),
    ask: async () => {
      await sleep(20);
      rmLink(w.configPath);
      symlinkSync(y, w.configPath);
      // the second operation completes through the retargeted link while the first prompt is still open
      const second = await setupStatusLine({ config: loadConfig(w.configPath, w.env), env: w.env, home: w.home, out: sink(), err: sink(), flag: "yes" });
      assert.equal(second.status, "applied");
      return "n";
    },
  });
  const r = await first;
  assert.equal(r.status, "aborted");
  const ys = JSON.parse(readFileSync(y, "utf8")).claudeStatusLine;
  assert.equal(ys.state, "installed");
  assert.deepEqual(ys.original, original);
  assert.equal(readFileSync(x, "utf8"), "{}\n");
  assert.deepEqual(w.read().statusLine, OURS);
  const rr = await restoreStatusLine({ config: loadConfig(w.configPath, w.env), out: sink(), err: sink() });
  assert.equal(rr.status, "restored");
});

// ---- round 6 ----
test("R10 (r6): a missing config folder under a symlinked parent still applies", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo keep" } } });
  mkdirSync(join(w.dir, "realcfg"));
  symlinkSync(join(w.dir, "realcfg"), join(w.dir, "linkcfg"));
  const configPath = join(w.dir, "linkcfg", "llmtop", "config.json");
  const r = await setupStatusLine({ config: loadConfig(configPath, w.env), env: w.env, home: w.home, out: sink(), err: sink(), flag: "yes" });
  assert.equal(r.status, "applied");
  assert.equal(JSON.parse(readFileSync(join(w.dir, "realcfg", "llmtop", "config.json"), "utf8")).claudeStatusLine.state, "installed");
  assert.deepEqual(w.read().statusLine, OURS);
});

test("R10 (r6): an aborted retarget leaves no stray backup", async () => {
  const w = world({ settings: { a: 1 } });
  const x = join(w.dir, "x.json");
  const y = join(w.dir, "y.json");
  writeFileSync(x, "{}\n");
  writeFileSync(y, "{}\n");
  symlinkSync(x, w.configPath);
  const r = await setupStatusLine({
    config: loadConfig(w.configPath, w.env), env: w.env, home: w.home, out: sink(), err: sink(),
    ask: async () => { rmLink(w.configPath); symlinkSync(y, w.configPath); return "y"; },
  });
  assert.equal(r.status, "aborted");
  assert.equal(w.backups().length, 0);
});

// ---- round 7 ----
const upToDateDeps = (w, calls) => ({
  env: w.env,
  currentVersion: "0.0.2",
  fetchLatestVersion: async () => "0.0.2",
  detectInstallMode: () => ({ mode: "global", packageManager: "npm" }),
  findRunningServers: () => ({ servers: [] }),
  runPackageManager: () => { throw new Error("must not install"); },
  rescan: () => { throw new Error("must not scan"); },
  setupStatusLine: (args) => { calls.push(args); return { ok: true, stdout: "step ran\n", stderr: "" }; },
  setupStatusLineHere: async (args) => { calls.push(args); args.out.write("step ran\n"); return { status: "applied" }; },
});

test("F1: update --statusline runs the step once even when already up to date, never with --check", async () => {
  const w = world({ settings: {} });
  const calls = [];
  const out = sink();
  const code = await updateCommand({ config: w.config(), options: { statusline: "yes" }, out, err: sink(), deps: upToDateDeps(w, calls) });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].flag, "yes");
  assert.match(out.toString(), /already up to date/);
  assert.match(out.toString(), /step ran/);
  const checked = [];
  await updateCommand({ config: w.config(), options: { check: true, statusline: "yes" }, out: sink(), err: sink(), deps: upToDateDeps(w, checked) });
  assert.equal(checked.length, 0);
  const plain = [];
  await updateCommand({ config: w.config(), options: {}, out: sink(), err: sink(), deps: upToDateDeps(w, plain) });
  assert.equal(plain.length, 0); // no terminal, no flag: nothing to do
  const tty = [];
  await updateCommand({ config: w.config(), options: {}, out: sink(), err: sink(), deps: { ...upToDateDeps(w, tty), isTTY: true } });
  assert.equal(tty.length, 1); // in a terminal the offer is made
});

test("F1: start --statusline yes applies the step while a server is running, then reports the server as before", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo keep" } } });
  const err = sink();
  const code = await startCommand({
    config: w.config(),
    options: { port: 0, statusline: "yes" },
    out: sink(),
    err,
    deps: { env: w.env, home: w.home, findRunningServers: () => ({ servers: [{ pid: 7, port: 4310 }] }), startBackgroundServer: async () => ({ alreadyRunning: true, server: { pid: 7, port: 4310 } }) },
  });
  assert.equal(code, 1);
  assert.match(err.toString(), /already running/);
  assert.deepEqual(w.read().statusLine, OURS);
});

test("F1: the no-terminal hint names commands that work", async () => {
  const w = world({ settings: {} });
  const r = await setup(w, {});
  assert.match(r.out, /llmtop start --statusline yes/);
  assert.match(r.out, /llmtop update --statusline yes/);
});

test("F1: uninstall --purge keeps the config when the restore failed, and says so", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  const installed = await setup(w, { ask: async () => "y" });
  writeFileSync(w.file, "{ broken");
  const out = sink();
  const err = sink();
  const removed = [];
  const code = await uninstallCommand({
    config: w.config(),
    options: { yes: true, purge: true },
    out,
    err,
    deps: { env: w.env, home: w.home, detectInstallMode: () => ({ mode: "local", root: "/x" }), findRunningServers: () => ({ servers: [], staleState: false }), hasGlobalPackage: () => false, rm: (p) => removed.push(p) },
  });
  assert.equal(code, 1);
  assert.deepEqual(removed, []);
  assert.match(out.toString() + err.toString(), /kept .*config/i);
  assert.ok(err.toString().includes(installed.backup));
});

test("F1: restore removes a settings.json that llmtop created, and only while it holds exactly what llmtop wrote", async () => {
  const w = world({ settings: undefined });
  const r = await setup(w, { flag: "yes" });
  assert.equal(r.status, "applied");
  assert.deepEqual(w.read(), { statusLine: OURS });
  const back = await restoreStatusLine({ config: w.config(), out: sink(), err: sink() });
  assert.equal(back.status, "restored");
  assert.equal(existsSync(w.file), false);
  assert.equal(w.saved().claudeStatusLine, undefined);

  const w2 = world({ settings: undefined });
  await setup(w2, { flag: "yes" });
  writeFileSync(w2.file, JSON.stringify({ statusLine: OURS, theme: "dark" }));
  await restoreStatusLine({ config: w2.config(), out: sink(), err: sink() });
  assert.deepEqual(w2.read(), { theme: "dark" });
});

// ---- round 8 ----
test("R8-1: a terminal `start` while a server runs still offers the step, then reports the server", async () => {
  const w = world({ settings: {} });
  const asked = [];
  const err = sink();
  const code = await startCommand({
    config: w.config(),
    options: { port: 0 },
    out: sink(),
    err,
    deps: { env: w.env, home: w.home, ask: async (p) => { asked.push(p); return "y"; }, findRunningServers: () => ({ servers: [{ pid: 7, port: 4310 }] }), startBackgroundServer: async () => ({ alreadyRunning: true, server: { pid: 7, port: 4310 } }) },
  });
  assert.equal(code, 1);
  assert.equal(asked.filter((p) => /Change it/.test(p)).length, 1);
  assert.deepEqual(w.read().statusLine, OURS);
  assert.match(err.toString(), /already running/);
  // no terminal, no flag, a server running: silent and unchanged
  const w2 = world({ settings: {} });
  const out2 = sink();
  await startCommand({ config: w2.config(), options: { port: 0 }, out: out2, err: sink(), deps: { env: w2.env, home: w2.home, input: new PassThrough(), findRunningServers: () => ({ servers: [{ pid: 7, port: 4310 }] }), startBackgroundServer: async () => ({ alreadyRunning: true, server: { pid: 7, port: 4310 } }) } });
  assert.deepEqual(w2.read(), {});
  assert.equal(out2.toString(), "");
});

test("O1 O3: an up-to-date update runs the step in-process, quietly unless asked, never through the PATH launcher", async () => {
  const w = world({ settings: {} });
  const spawned = [];
  const local = [];
  const base = { ...upToDateDeps(w, spawned), setupStatusLine: (a) => { spawned.push(a); return { ok: true, stdout: "", stderr: "" }; }, setupStatusLineHere: async (a) => { local.push(a); return { status: "applied" }; } };
  await updateCommand({ config: w.config(), options: { statusline: "yes" }, out: sink(), err: sink(), deps: base });
  await updateCommand({ config: w.config(), options: {}, out: sink(), err: sink(), deps: { ...base, isTTY: true } });
  assert.equal(spawned.length, 0);
  assert.equal(local.length, 2);
  assert.equal(local[0].flag, "yes");
  assert.equal(local[0].quiet, false);
  assert.equal(local[1].quiet, true);
});

test("O3: quiet setup stays silent when the statusLine already runs llmtop statusline; explicit does not", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "llmtop statusline --then 'x'" } } });
  const quiet = await setup(w, { ask: async () => "y", quiet: true });
  assert.equal(quiet.status, "already");
  assert.equal(quiet.out + quiet.err, "");
  const loud = await setup(w, { ask: async () => "y" });
  assert.match(loud.out, /already runs llmtop statusline/);
});

test("O2: uninstall stops before removing the package when the statusLine restore fails", async () => {
  const w = world({ settings: { statusLine: { type: "command", command: "echo hi" } } });
  await setup(w, { ask: async () => "y" });
  writeFileSync(w.file, "{ broken");
  const calls = [];
  const err = sink();
  const code = await uninstallCommand({
    config: w.config(),
    options: { yes: true, purge: true },
    out: sink(),
    err,
    deps: {
      env: w.env, home: w.home,
      detectInstallMode: () => ({ mode: "global", packageManager: "npm" }),
      findRunningServers: () => ({ servers: [{ pid: 9, port: 1 }], staleState: false }),
      stopRunningServers: async () => { calls.push("stop"); return { stopped: [], failed: [] }; },
      runPackageManager: () => { calls.push("pm"); return { ok: true, command: "npm" }; },
      rm: () => calls.push("rm"),
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.match(err.toString(), /llmtop uninstall/);
});
