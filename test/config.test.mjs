import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfigDir, defaultConfigPath, loadConfig, ROOT } from "../src/config.mjs";
import { projectOf } from "../src/derive.mjs";

test("default config and data resolve under XDG / ~/.config/llmtop", () => {
  const home = "/tmp/fake-home";
  assert.equal(defaultConfigDir({}, home), join(home, ".config", "llmtop"));
  assert.equal(defaultConfigDir({ XDG_CONFIG_HOME: "/tmp/xdg-cfg" }, home), join("/tmp/xdg-cfg", "llmtop"));
  assert.equal(defaultConfigDir({ XDG_CONFIG_HOME: "relative/path" }, home), join(home, ".config", "llmtop"));

  assert.equal(defaultConfigPath({ LLMTOP_CONFIG: "/custom/cfg.json", XDG_CONFIG_HOME: "/tmp/xdg-cfg" }, home), "/custom/cfg.json");

  const dir = mkdtempSync(join(tmpdir(), "llmtop-xdg-"));
  const xdgCfg = defaultConfigPath({ XDG_CONFIG_HOME: dir }, home);
  assert.equal(xdgCfg, join(dir, "llmtop", "config.json"));

  const c = loadConfig(undefined, { XDG_CONFIG_HOME: dir });
  assert.equal(c.configPath, xdgCfg);
  assert.equal(c.data, join(dir, "llmtop", "data"));
  assert.equal(c.archive, join(dir, "llmtop", "data", "archive"));
  assert.equal(c.database, join(dir, "llmtop", "data", "usage.db"));

  const customData = join(dir, "custom-data");
  const cDataEnv = loadConfig(undefined, { XDG_CONFIG_HOME: dir, LLMTOP_DATA: customData });
  assert.equal(cDataEnv.data, customData);

  const file = join(dir, "explicit.json");
  writeFileSync(file, JSON.stringify({ data: "./stored" }));
  assert.equal(loadConfig(file, { LLMTOP_DATA: customData }).data, join(dir, "stored"));
});

test("a missing config file means defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const c = loadConfig(join(dir, "none.json"), { ...process.env, LLMTOP_DATA: "" }); // the runner isolates LLMTOP_DATA; this test is about its default
  assert.equal(c.providers.claude.transcripts, join(homedir(), ".claude", "projects"));
  assert.equal(c.providers.codex.transcripts, join(homedir(), ".codex", "sessions"));
  assert.equal(c.providers.agy.transcripts, join(homedir(), ".gemini", "antigravity-cli"));
  assert.equal(c.data, join(dir, "data"));
  assert.equal(c.database, join(dir, "data", "usage.db"));
  assert.equal(c.prices, join(ROOT, "prices.md"));
  assert.equal(c.port, 4310);
  assert.equal(c.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("known keys are read and unknown keys are returned untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  writeFileSync(file, JSON.stringify({ port: 5000, timeZone: "UTC", extra: { a: 1 } }));
  const c = loadConfig(file);
  assert.deepEqual([c.port, c.timeZone, c.extra], [5000, "UTC", { a: 1 }]);
  writeFileSync(file, "{");
  assert.throws(() => loadConfig(file), /cannot read config/);
});

test("the project is the nearest folder with .git at or above the cwd, else the cwd's own name", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  mkdirSync(join(dir, "alpha", ".git"), { recursive: true });
  mkdirSync(join(dir, "alpha", "pkg", "deep"), { recursive: true });
  mkdirSync(join(dir, "plain"), { recursive: true });
  assert.deepEqual(projectOf(join(dir, "alpha", "pkg", "deep")), { name: "alpha", onDisk: true });
  assert.deepEqual(projectOf(join(dir, "plain")), { name: "plain", onDisk: true });
  assert.deepEqual(projectOf(join(dir, "gone", "x")), { name: "x", onDisk: false });
  assert.deepEqual(projectOf(join(dir, "alpha", "deleted-sub")), { name: "deleted-sub", onDisk: false });

  mkdirSync(join(dir, "main-repo", ".git", "worktrees", "wt1"), { recursive: true });
  mkdirSync(join(dir, "wt-dir"), { recursive: true });
  writeFileSync(join(dir, "wt-dir", ".git"), `gitdir: ${join(dir, "main-repo", ".git", "worktrees", "wt1")}\n`);
  assert.deepEqual(projectOf(join(dir, "wt-dir")), { name: "main-repo", onDisk: true });

  mkdirSync(join(dir, "sandbox", "repo", ".git"), { recursive: true });
  writeFileSync(join(dir, "sandbox", "repo", ".git", "config"), '[remote "origin"]\n\turl = git@host:org/my-target.git\n');
  assert.deepEqual(projectOf(join(dir, "sandbox", "repo")), { name: "my-target", onDisk: true });

  mkdirSync(join(dir, "scratch", "repo", ".git", "worktrees", "wt2"), { recursive: true });
  writeFileSync(join(dir, "scratch", "repo", ".git", "config"), '[remote "origin"]\n\turl = git@host:org/real-proj.git\n');
  mkdirSync(join(dir, "wt2-dir"), { recursive: true });
  writeFileSync(join(dir, "wt2-dir", ".git"), `gitdir: ${join(dir, "scratch", "repo", ".git", "worktrees", "wt2")}\n`);
  assert.deepEqual(projectOf(join(dir, "wt2-dir")), { name: "real-proj", onDisk: true });

  mkdirSync(join(dir, "detached", "repo", ".git"), { recursive: true });
  writeFileSync(join(dir, "detached", "repo", ".git", "config"), "[core]\n\tbare = false\n");
  writeFileSync(join(dir, "detached", "repo", "pyproject.toml"), '[project]\nname = "demo-app"\nversion = "0.1.0"\n');
  assert.deepEqual(projectOf(join(dir, "detached", "repo")), { name: "demo-app", onDisk: true });
  assert.equal(projectOf(null), null);
});

test("providers default to claude, codex and agy and expand their transcripts path; an unknown one is an error naming it", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  writeFileSync(file, JSON.stringify({ providers: { claude: { transcripts: "~/x" }, codex: { transcripts: "~/y" }, agy: { transcripts: "~/z" } } }));
  assert.deepEqual(loadConfig(file).providers, {
    claude: { transcripts: join(homedir(), "x"), roots: [] },
    codex: { transcripts: join(homedir(), "y"), roots: [] },
    agy: { transcripts: join(homedir(), "z"), roots: [] },
  });
  const defaults = loadConfig(join(dir, "none.json"), {}).providers;
  assert.deepEqual(Object.keys(defaults), ["claude", "codex", "agy"]);
  assert.equal(defaults.claude.transcripts, join(homedir(), ".claude", "projects"));
  assert.equal(defaults.codex.transcripts, join(homedir(), ".codex", "sessions"));
  assert.equal(defaults.agy.transcripts, join(homedir(), ".gemini", "antigravity-cli"));
  const fromEnv = loadConfig(join(dir, "none.json"), { CLAUDE_CONFIG_DIR: "/opt/claude-cfg", CODEX_HOME: "/opt/codex-home" }).providers;
  assert.equal(fromEnv.claude.transcripts, join("/opt/claude-cfg", "projects"));
  assert.equal(fromEnv.codex.transcripts, join("/opt/codex-home", "sessions"));
  writeFileSync(file, JSON.stringify({ providers: { claude: {}, mystery: {} } }));
  assert.throws(() => loadConfig(file), /unknown provider "mystery"/);
});

test("a host package's own keys pass through the loader untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  const own = { sources: ["~/a"], nested: { n: 1 }, flag: true };
  writeFileSync(file, JSON.stringify({ port: 5001, ...own }));
  const c = loadConfig(file);
  assert.deepEqual({ sources: c.sources, nested: c.nested, flag: c.flag }, own);
  assert.equal(c.port, 5001);
});

test("machines are validated, get their defaults, and their mirrors live under <data>/remotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  const load = (machines) => {
    writeFileSync(file, JSON.stringify({ machines }));
    return loadConfig(file, {});
  };
  const none = loadConfig(join(dir, "none.json"), {});
  assert.deepEqual(none.machines, {});
  assert.equal(none.remotes, join(dir, "data", "remotes"));

  assert.deepEqual(load({ box: { host: "me@box.lan" }, "srv-2.eu": { host: "srv", command: "/opt/node/bin/node /opt/llmtop/bin/llmtop.mjs", archive: "/srv/llmtop/archive", note: "kept" } }).machines, {
    box: { host: "me@box.lan", command: "llmtop", archive: ".config/llmtop/data/archive" },
    "srv-2.eu": { host: "srv", command: "/opt/node/bin/node /opt/llmtop/bin/llmtop.mjs", archive: "/srv/llmtop/archive", note: "kept" },
  });

  for (const name of ["Box", "-box", ".box", "a/b", "a b", "..", ""]) assert.throws(() => load({ [name]: { host: "h" } }), /the name must be/, JSON.stringify(name));
  assert.throws(() => load({ local: { host: "h" } }), /machine "local" in .*c\.json: "local" names this machine/);
  for (const host of ["-oProxyCommand=touch pwned", "-oProxyCommand=evil", "a;rm -rf x", "a b", "h$(id)", "h`id`", "h|x", "h&x", "h>x", "h'x", "h\nx", "host:path", "a@-F", "a@-J", "-x", "a@", "@b", "a@b@c", "", 5, undefined]) {
    assert.throws(() => load({ box: { host } }), /machine "box" in .*: host must be/, JSON.stringify(host));
  }
  for (const command of ["llmtop\nrm -rf x", "", "  ", 7]) assert.throws(() => load({ box: { host: "h", command } }), /command must be one line/, JSON.stringify(command));
  for (const archive of ["a\nb", "-e sh", "my archive", "a;b", "$(id)", "", 7]) assert.throws(() => load({ box: { host: "h", archive } }), /archive must be a path/, JSON.stringify(archive));
  for (const machines of [[], "box", 3, { box: "host" }, { box: null }]) assert.throws(() => load(machines), /machines? /, JSON.stringify(machines));

  // The machine command loads the file with invalid entries kept and marked, so it can list and remove them.
  writeFileSync(file, JSON.stringify({ machines: { ok: { host: "h" }, bad: { host: "a@-F", command: "x" }, worse: null } }));
  const tolerant = loadConfig(file, {}, { tolerantMachines: true }).machines;
  assert.deepEqual(tolerant.ok, { host: "h", command: "llmtop", archive: ".config/llmtop/data/archive" });
  assert.deepEqual(Object.keys(tolerant.bad).sort(), ["host", "invalid"]);
  assert.equal(tolerant.bad.host, "a@-F");
  assert.match(tolerant.bad.invalid, /machine "bad" in .*: host must be/);
  assert.equal(tolerant.worse.host, "");
  assert.match(tolerant.worse.invalid, /must be an object with a host/);
});

test("allowedHosts defaults to none, is lowercased, and a malformed list is a clear error", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  const load = (allowedHosts) => {
    writeFileSync(file, JSON.stringify({ allowedHosts }));
    return loadConfig(file, {}).allowedHosts;
  };
  assert.deepEqual(loadConfig(join(dir, "none.json"), {}).allowedHosts, []);
  assert.deepEqual(load(undefined), []);
  assert.deepEqual(load([]), []);
  assert.deepEqual(load(["Llmtop.Example.com", "10.0.0.5", "[::1]", "box"]), ["llmtop.example.com", "10.0.0.5", "[::1]", "box"]);
  for (const bad of ["llmtop.example.com", [1], ["https://a.example"], ["a.example:4310"], ["a.example/x"], ["*.example.com"], [""], [" a.example"], null]) {
    assert.throws(() => load(bad), /allowedHosts in .*c\.json must be a list of host names/, JSON.stringify(bad));
  }
});

test("quotaCommand is valid only as a non-empty string list on agy roots and errors never print its contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const file = join(dir, "c.json");
  const rootPath = join(dir, "agent-1");
  const secret = "SECRET-TOKEN-DO-NOT-PRINT";
  const load = (providers) => {
    writeFileSync(file, JSON.stringify({ providers }));
    return loadConfig(file, {});
  };
  const ok = load({ agy: { roots: [{ path: rootPath, label: "agent-1", quotaCommand: ["prog", "--arg", secret] }] } });
  assert.deepEqual(ok.providers.agy.roots[0].quotaCommand, ["prog", "--arg", secret]);
  assert.equal(ok.providers.agy.roots[0].path, rootPath);

  for (const bad of [secret, [], ["prog", 42], ["   ", secret], [1], null]) {
    assert.throws(() => load({ agy: { roots: [{ path: rootPath, quotaCommand: bad }] } }), (err) => {
      assert.match(err.message, /providers\.agy\.roots/);
      assert.ok(err.message.includes(rootPath), `expected path in: ${err.message}`);
      assert.ok(!err.message.includes(secret), `command leaked in: ${err.message}`);
      return true;
    }, JSON.stringify(bad));
  }

  for (const prov of ["claude", "codex"]) {
    assert.throws(() => load({ [prov]: { roots: [{ path: rootPath, quotaCommand: ["prog", secret] }] } }), (err) => {
      assert.match(err.message, new RegExp(`providers\\.${prov}\\.roots`));
      assert.ok(err.message.includes(rootPath), `expected path in: ${err.message}`);
      assert.ok(!err.message.includes(secret), `command leaked in: ${err.message}`);
      return true;
    }, prov);
  }

  for (const prov of ["agy", "claude", "codex"]) {
    for (const badPath of [undefined, "", "   ", 123]) {
      const entry = { quotaCommand: ["prog", secret], ...(badPath !== undefined ? { path: badPath } : {}) };
      assert.throws(() => load({ [prov]: { roots: [entry] } }), (err) => {
        assert.match(err.message, /entry 0 needs a path/);
        assert.ok(!err.message.includes(secret), `command leaked in: ${err.message}`);
        return true;
      }, `${prov} path=${JSON.stringify(badPath)}`);
    }
  }
});
