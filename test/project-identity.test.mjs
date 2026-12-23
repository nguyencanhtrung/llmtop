import assert from "node:assert/strict";
import fs, { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeRepositoryId, remoteOf, validRepositoryId } from "../src/project-identity.mjs";
import { loadConfig } from "../src/config.mjs";
import { scan } from "../src/scan.mjs";
import { derive } from "../src/derive.mjs";
import { loadRows, groupBy, totals } from "../src/usage.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const repo = (root, url) => {
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "config"), `[remote "origin"]\n url = ${url}\n`);
  return root;
};
const withDb = (home, fn) => { const db = new DatabaseSync(join(home.data, "usage.db")); try { return fn(db); } finally { db.close(); } };
const session = (home, id) => withDb(home, (db) => ({ ...db.prepare("SELECT project, project_id, source FROM sessions WHERE id = ?").get(id) }));
const cfg = (home, machines = []) => ({ ...loadConfig(home.config), machines: Object.fromEntries(machines.map((m) => [m, {}])) });
const emit = (home, id, cwd, targets = []) => writeTranscript(home.transcripts, "synthetic", id, [
  user("2026-11-01T01:00:00Z", "synthetic", { cwd }),
  ...targets.map((target, i) => assistant("2026-11-01T01:00:05Z", `${id}-${i}`, { input_tokens: 10, output_tokens: 5 }, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tool-${id}-${i}`, name: "Edit", input: { file_path: join(target, "main.ts") } }],
  })),
  assistant("2026-11-01T01:01:00Z", `${id}-last`, { input_tokens: 10, output_tokens: 5 }, { rec: { cwd } }),
]);

test("supported remotes normalize credentials, protocols, suffixes; case, host, namespace and ports stay distinct", () => {
  for (const raw of ["git@EXAMPLE.com:Owner/Repo.git", "ssh://git:secret@EXAMPLE.com:22/Owner/Repo.git?token=secret#x", "https://user:secret@EXAMPLE.com:443/Owner/Repo.git/"]) {
    assert.equal(normalizeRepositoryId(raw), "git:example.com/Owner/Repo");
  }
  for (const raw of ["https://other.example/Owner/Repo", "https://example.com/Else/Repo", "https://example.com/owner/Repo", "ssh://example.com:2222/Owner/Repo", "https://example.com:8443/Owner/Repo"]) {
    assert.notEqual(normalizeRepositoryId(raw), "git:example.com/Owner/Repo");
  }
  for (const raw of ["/local/repo", "../repo", "file:///repo", "http://example.com/a/b", "https://example.com/a/../b", "https://example.com/a/%2e%2e/b", "ssh://example.com/~/repo", "host:/absolute/repo", "https://example.com/a%2fb"]) assert.equal(normalizeRepositoryId(raw), null, raw);
  for (const raw of ["git:example.com/Owner/Repo", "git:example.com:2222/Owner/Repo", "git:example.com:22/Owner/Repo", "git:example.com:443/Owner/Repo", "git@localhost:team/app.git"]) assert.ok(validRepositoryId(raw) || normalizeRepositoryId(raw) === "git:localhost/team/app", raw);
  for (const raw of ["gh:owner/repo", "work:team/app", "ssh://work/team/app", "git@github.com-work:org/repo.git", "ssh://git@github.com-work/org/repo.git"]) assert.equal(normalizeRepositoryId(raw), null, raw);
  for (const raw of ["git:user:password@example.com/a/b", "git:EXAMPLE.com/a/b", "unknown:local:repo", "git:example.com/a/b?secret=x", "git:example.com/" + "x".repeat(2050)]) assert.equal(validRepositoryId(raw), false, raw);
});

test("remote sections cannot borrow URLs; submodule gitdir and shared commondir use cached config including misses", () => {
  const home = makeHome(), common = join(home.dir, "common"), first = join(home.dir, "first"), second = join(home.dir, "second");
  for (const dir of [common, first, second]) mkdirSync(dir, { recursive: true });
  for (const dir of [first, second]) writeFileSync(join(dir, "commondir"), "../common\n");
  writeFileSync(join(common, "config"), '[remote "origin"]\n fetch = x\n[branch "main"]\n url = https://wrong.example/owner/wrong\n[remote "upstream"]\n url = git@example.com:owner/right.git\n');
  const cache = new Map();
  assert.equal(remoteOf(first, cache).id, "git:example.com/owner/right");
  rmSync(join(common, "config"));
  assert.equal(remoteOf(second, cache).id, "git:example.com/owner/right", "shared config is not reread");
  const missing = new Map();
  assert.equal(remoteOf(first, missing).id, null);
  writeFileSync(join(common, "config"), '[remote "origin"]\n url = https://example.com/owner/new\n');
  assert.equal(remoteOf(second, missing).id, null, "shared missing config cached for scan lifetime");
  const submodule = join(home.dir, "submodule");
  mkdirSync(submodule);
  writeFileSync(join(submodule, ".git"), "gitdir: ../first\n");
  emit(home, sid(501), submodule);
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, sid(501)).project_id, "git:example.com/owner/new");

  const multiUrl = join(home.dir, "multi-url", ".git");
  mkdirSync(multiUrl, { recursive: true });
  writeFileSync(join(multiUrl, "config"), '[remote "origin"]\n url = git@example.com:owner/a.git\n url = git@example.com:owner/b.git\n[remote "upstream"]\n url = git@example.com:owner/up.git\n');
  assert.deepEqual(remoteOf(multiUrl, new Map()), { id: null, url: null, common: multiUrl });

  const localOrigin = join(home.dir, "local-origin", ".git");
  mkdirSync(localOrigin, { recursive: true });
  writeFileSync(join(localOrigin, "config"), '[remote "origin"]\n url = /local/repo\n[remote "upstream"]\n url = git@example.com:owner/up.git\n');
  assert.deepEqual(remoteOf(localOrigin, new Map()), { id: null, url: "/local/repo", common: localOrigin });

  for (const order of [
    '[remote "fork"]\n url = git@example.com:fork/app.git\n[remote "upstream"]\n url = git@example.com:up/app.git\n',
    '[remote "upstream"]\n url = git@example.com:up/app.git\n[remote "fork"]\n url = git@example.com:fork/app.git\n',
  ]) {
    const amb = join(home.dir, `amb-${order.length}`, ".git");
    mkdirSync(amb, { recursive: true });
    writeFileSync(join(amb, "config"), order);
    assert.deepEqual(remoteOf(amb, new Map()), { id: null, url: null, common: amb });
  }

  for (const [name, cfgText, expectedUrl] of [
    ["insteadof", '[remote "origin"]\n url = gh:owner/repo\n[url "https://github.com/"]\n insteadOf = gh:\n', "gh:owner/repo"],
    ["pushinsteadof", '[remote "origin"]\n url = https://mirror.example/owner/repo.git\n[url "https://primary.example/"]\n pushInsteadOf = https://mirror.example/\n', "https://mirror.example/owner/repo.git"],
  ]) {
    const dir = join(home.dir, name, ".git");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config"), cfgText);
    assert.deepEqual(remoteOf(dir, new Map()), { id: null, url: expectedUrl, common: dir });
  }
});

test("same-name hub and target select target root; identity survives deletion, forced derives and rebuild", () => {
  const home = makeHome(), id = sid(502);
  const hub = repo(join(home.dir, "hub", "dashboard"), "https://example.com/hub/dashboard.git");
  const target = repo(join(home.dir, "target", "dashboard"), "git@example.com:target/dashboard.git");
  emit(home, id, hub, [target, target, target, target, hub]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project, "dashboard");
  assert.equal(session(home, id).project_id, "git:example.com/target/dashboard");
  const metadata = JSON.parse(readFileSync(join(home.data, "archive", "claude", "project-ids.json"), "utf8"));
  assert.deepEqual(metadata, { [id]: "git:example.com/target/dashboard" });
  rmSync(target, { recursive: true });
  withDb(home, (db) => { for (let i = 0; i < 3; i++) derive(db, cfg(home), { full: true }); });
  assert.equal(session(home, id).project_id, metadata[id]);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project_id, metadata[id]);
});

test("equivalent checkouts aggregate by ID, equal labels separate, CLI IDs and legacy name errors agree with dashboard", () => {
  const home = makeHome();
  const roots = [repo(join(home.dir, "one", "dashboard"), "git@example.com:team/dashboard.git"),
    repo(join(home.dir, "two", "dashboard"), "https://example.com/team/dashboard.git"),
    repo(join(home.dir, "three", "dashboard"), "https://other.example/team/dashboard.git")];
  roots.forEach((cwd, i) => emit(home, sid(510 + i), cwd));
  assert.equal(home.run("scan").code, 0);
  const rows = withDb(home, (db) => loadRows(db, cfg(home)));
  assert.equal(rows.projectIds.length, 2);
  assert.deepEqual(rows.projectNames, ["dashboard", "dashboard"]);
  assert.equal(new Set(rows.projects).size, 2);
  const grouped = groupBy(rows, rows.facts, "project");
  assert.equal(grouped.reduce((n, g) => n + g.tokens, 0), totals(rows, rows.facts).tokens);
  const args = ["usage", "--since", "2026-01-01", "--until", "2026-12-31", "--json", "--by", "project"];
  const output = home.run(...args, "--project", "git:example.com/team/dashboard");
  assert.equal(output.code, 0, output.stderr);
  const json = JSON.parse(output.stdout);
  assert.equal(json.total.sessions, 2);
  assert.equal(json.groups[0].rows[0].key, "git:example.com/team/dashboard");
  assert.equal(home.run(...args, "--project", "dashboard").code, 1);
  assert.match(home.run(...args, "--project", "dashboard").stderr, /ambiguous project name/);
  assert.match(home.run(...args, "--project", "absent").stderr, /no project named/);
  const dashboard = buildUsageRows(cfg(home));
  assert.deepEqual(dashboard.projectIds, rows.projectIds);
  rmSync(roots[2], { recursive: true });
  // Distinct ID URL stays valid when another same-name identity is added/removed.
  assert.equal(home.run(...args, "--project", rows.projectIds[0]).code, 0);
});

test("legacy receiver fallbacks stay source-specific; delayed ID metadata refreshes without parsing and copies count once", async () => {
  const remote = makeHome(), client = makeHome(), id = sid(520);
  const root = repo(join(remote.dir, "dashboard"), "https://example.com/team/dashboard.git");
  emit(remote, id, root);
  await scan(cfg(remote));
  const mirror = (name) => join(client.data, "remotes", name, "archive");
  for (const name of ["alpha", "beta"]) {
    cpSync(join(remote.data, "archive"), mirror(name), { recursive: true });
    rmSync(join(mirror(name), "claude", "project-ids.json"));
    writeFileSync(join(mirror(name), "VERSION"), "1\n");
  }
  await scan(cfg(client, ["alpha", "beta"]));
  assert.deepEqual(session(client, id), { project: "dashboard", project_id: null, source: "alpha" });
  let rows = withDb(client, (db) => loadRows(db, cfg(client, ["alpha", "beta"])));
  assert.deepEqual(rows.projectIds, ["unknown:alpha:dashboard"]);
  assert.equal(rows.facts.reduce((n, f) => n + f.q, 0), 1);
  const sidecar = join(mirror("alpha"), "claude", "project-ids.json");
  writeFileSync(sidecar, JSON.stringify({ [id]: "git:example.com/team/dashboard" }));
  const result = await scan(cfg(client, ["alpha", "beta"]));
  assert.equal(result.records, 0);
  assert.equal(session(client, id).project_id, "git:example.com/team/dashboard");
  withDb(client, (db) => db.exec("CREATE TABLE updates(n); CREATE TRIGGER count_updates AFTER UPDATE ON sessions BEGIN INSERT INTO updates VALUES(1); END"));
  writeFileSync(sidecar, `{\n  "${id}": "git:example.com/team/dashboard"\n}`);
  await scan(cfg(client, ["alpha", "beta"]));
  assert.equal(withDb(client, (db) => db.prepare("SELECT count(*) n FROM updates").get().n), 0);
  // The rejected mirror cannot inject metadata; healthy source metadata remains authoritative.
  writeFileSync(join(mirror("alpha"), "VERSION"), "99\n");
  writeFileSync(sidecar, JSON.stringify({ [id]: "git:evil.example/wrong/repo" }));
  await scan(cfg(client, ["alpha", "beta"]));
  assert.equal(session(client, id).project_id, "git:example.com/team/dashboard");
});

for (const invalid of ["array", "credential", "oversize", "inherited", "symlink", "directory"]) test(`identity sidecar rejects ${invalid} metadata`, async () => {
  const remote = makeHome(), client = makeHome(), id = invalid === "inherited" ? "constructor" : sid(530);
  emit(remote, id, "/synthetic/dashboard");
  await scan(cfg(remote));
  const root = join(client.data, "remotes", "box", "archive");
  cpSync(join(remote.data, "archive"), root, { recursive: true });
  const sidecar = join(root, "claude", "project-ids.json");
  const valid = JSON.stringify({ [id]: "git:example.com/team/dashboard" });
  if (invalid === "symlink") { const target = join(client.dir, "sidecar.json"); writeFileSync(target, valid); symlinkSync(target, sidecar); }
  else if (invalid === "directory") mkdirSync(sidecar);
  else writeFileSync(sidecar, invalid === "array" ? `[${JSON.stringify("git:example.com/team/dashboard")}]` : invalid === "inherited" ? "{}" : JSON.stringify({ [id]: invalid === "credential" ? "git:user:secret@example.com/team/dashboard" : "git:example.com/" + "x".repeat(2050) }));
  await scan(cfg(client, ["box"]));
  assert.equal(session(client, id).project_id, null);
});

test("legacy archive launched from live hub with deleted target keeps project name without attaching hub ID", () => {
  const home = makeHome(), id = sid(540);
  const hub = repo(join(home.dir, "hub", "dashboard"), "https://example.com/hub/dashboard.git");
  const target = repo(join(home.dir, "target", "dashboard"), "git@example.com:target/dashboard.git");
  emit(home, id, hub, [target, target, target, target, target]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project_id, "git:example.com/target/dashboard");
  rmSync(join(home.data, "archive", "claude", "project-ids.json"));
  rmSync(join(home.data, "repo-ledger.json"), { force: true });
  writeFileSync(join(home.data, "archive", "VERSION"), "1\n");
  rmSync(target, { recursive: true });
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project, "dashboard");
  assert.equal(session(home, id).project_id, null);
});

test("main checkout and linked worktree combine weights against launch hub", () => {
  const home = makeHome(), id = sid(545);
  const hub = repo(join(home.dir, "hubapp"), "https://example.com/hub/hubapp.git");
  const target = repo(join(home.dir, "targetapp"), "git@example.com:team/targetapp.git");
  const wtGitDir = join(target, ".git", "worktrees", "wt1");
  mkdirSync(wtGitDir, { recursive: true });
  writeFileSync(join(wtGitDir, "commondir"), "../..\n");
  const wt = join(home.dir, "targetapp-wt");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
  emit(home, id, hub, [target, target, target, wt, wt, wt, hub, hub, hub, hub]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project, "targetapp");
  assert.equal(session(home, id).project_id, "git:example.com/team/targetapp");
});

test("bare-repo worktrees combine weights under one canonical name against launch hub", () => {
  const home = makeHome(), id = sid(546);
  const hub = repo(join(home.dir, "hubapp"), "https://example.com/hub/hubapp.git");
  const bare = join(home.dir, "app.git");
  mkdirSync(bare, { recursive: true });
  writeFileSync(join(bare, "config"), '[remote "origin"]\n url = git@example.com:team/app.git\n');
  const wtDirs = {};
  for (const name of ["main", "feat"]) {
    const gd = join(bare, "worktrees", name);
    mkdirSync(gd, { recursive: true });
    writeFileSync(join(gd, "commondir"), "../..\n");
    const wt = join(home.dir, `wt-${name}`);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${gd}\n`);
    wtDirs[name] = wt;
  }
  emit(home, id, hub, [wtDirs.main, wtDirs.main, wtDirs.main, wtDirs.feat, wtDirs.feat, wtDirs.feat, hub, hub, hub, hub]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(session(home, id).project_id, "git:example.com/team/app");
});

test("legacy --project name resolves across multiple checkout folder names for one repository ID", async () => {
  const remote = makeHome(), client = makeHome();
  const c1 = repo(join(remote.dir, "one", "dash-fork"), "git@example.com:team/dashboard.git");
  const c2 = repo(join(remote.dir, "two", "dashboard"), "https://example.com/team/dashboard.git");
  const other = repo(join(remote.dir, "three", "dashboard"), "https://other.example/team/dashboard.git");
  emit(remote, sid(550), c1);
  emit(remote, sid(551), c2);
  await scan(cfg(remote));
  const mirror = join(client.data, "remotes", "box", "archive");
  cpSync(join(remote.data, "archive"), mirror, { recursive: true });
  writeFileSync(join(mirror, "claude", "projects.json"), JSON.stringify({ [sid(550)]: "dash-fork", [sid(551)]: "dashboard" }));
  writeFileSync(join(mirror, "claude", "project-ids.json"), JSON.stringify({
    [sid(550)]: "git:example.com/team/dashboard",
    [sid(551)]: "git:example.com/team/dashboard",
  }));
  await scan(cfg(client, ["box"]));
  const args = ["usage", "--since", "2026-01-01", "--until", "2026-12-31", "--json", "--by", "project"];
  const byDash = client.run(...args, "--project", "dashboard");
  assert.equal(byDash.code, 0, byDash.stderr);
  assert.equal(JSON.parse(byDash.stdout).total.sessions, 2);
  const byFork = client.run(...args, "--project", "dash-fork");
  assert.equal(byFork.code, 0, byFork.stderr);
  assert.equal(JSON.parse(byFork.stdout).total.sessions, 2);
  emit(client, sid(552), other);
  await scan(cfg(client, ["box"]));
  assert.match(client.run(...args, "--project", "dashboard").stderr, /ambiguous project name/);
  assert.equal(client.run(...args, "--project", "dash-fork").code, 0);
});

test("incremental append reads only dirty repo configs and generic controls, never unchanged repos", async (t) => {
  const scratchBase = join(dirname(fileURLToPath(import.meta.url)), ".scratch");
  if (scratchBase.startsWith(tmpdir() + sep) || scratchBase.startsWith("/tmp/") || scratchBase.startsWith("/var/tmp/")) {
    t.skip("checkout is under a temp folder; inTmpDir reads every repo config");
    return;
  }
  mkdirSync(scratchBase, { recursive: true });
  const scratch = mkdtempSync(join(scratchBase, "work-"));
  const home = makeHome();
  try {
    const repos = [0, 1, 2, 3].map((i) => repo(join(scratch, `proj-${i}`), `https://example.com/team/proj-${i}.git`));
    const ctrl = repo(join(scratch, "control", "repo"), "https://example.com/team/control-app.git");
    for (let i = 0; i < repos.length; i++) emit(home, sid(560 + i), repos[i]);
    emit(home, sid(564), ctrl);

    const cfgReads = [];
    const origRead = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (p, ...rest) => {
      if (typeof p === "string" && p.endsWith("/.git/config")) cfgReads.push(p);
      return origRead(p, ...rest);
    });
    syncBuiltinESMExports();

    await scan(cfg(home));
    assert.equal(cfgReads.length, 5);

    const sideIds = join(home.data, "archive", "claude", "project-ids.json");
    const sideNames = join(home.data, "archive", "claude", "projects.json");
    const mtimeBefore = { ids: statSync(sideIds).mtimeMs, names: statSync(sideNames).mtimeMs };

    cfgReads.length = 0;
    await scan(cfg(home));
    assert.deepEqual(cfgReads, []);
    assert.equal(statSync(sideIds).mtimeMs, mtimeBefore.ids);
    assert.equal(statSync(sideNames).mtimeMs, mtimeBefore.names);

    // Append 1 record to proj-0: only proj-0 and generic-named control/repo configs are read.
    cfgReads.length = 0;
    writeTranscript(home.transcripts, "synthetic", sid(560), [
      assistant("2026-11-01T02:00:00Z", "560-app", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: repos[0] } }),
    ], { append: true });
    await scan(cfg(home));
    assert.deepEqual(cfgReads.sort(), [join(ctrl, ".git", "config"), join(repos[0], ".git", "config")].sort());

    // Changing proj-0's remote and appending updates its project_id.
    writeFileSync(join(repos[0], ".git", "config"), '[remote "origin"]\n url = https://example.com/team/proj-0-moved.git\n');
    writeTranscript(home.transcripts, "synthetic", sid(560), [
      assistant("2026-11-01T02:05:00Z", "560-moved", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: repos[0] } }),
    ], { append: true });
    await scan(cfg(home));
    assert.equal(session(home, sid(560)).project_id, "git:example.com/team/proj-0-moved");

    const incremental = withDb(home, (db) => db.prepare("SELECT id, project, project_id FROM sessions ORDER BY id").all());
    rmSync(join(home.data, "usage.db"));
    await scan(cfg(home));
    const rebuilt = withDb(home, (db) => db.prepare("SELECT id, project, project_id FROM sessions ORDER BY id").all());
    assert.deepEqual(rebuilt, incremental);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("path ledger recovers deleted worktrees and tombstones reused paths", async () => {
  const scratchBase = join(dirname(fileURLToPath(import.meta.url)), ".scratch");
  mkdirSync(scratchBase, { recursive: true });
  const scratch = mkdtempSync(join(scratchBase, "ledger-"));
  const home = makeHome();
  try {
    const wt = repo(join(scratch, "feature-wt"), "https://example.com/team/app.git");
    emit(home, sid(570), wt);
    await scan(cfg(home));
    assert.equal(session(home, sid(570)).project_id, "git:example.com/team/app");

    rmSync(wt, { recursive: true, force: true });
    emit(home, sid(571), wt);
    await scan(cfg(home));
    assert.equal(session(home, sid(571)).project_id, "git:example.com/team/app");

    // Reusing the exact same path for a different repository tombstones the path in repo-ledger.json.
    repo(wt, "https://example.com/other/new-app.git");
    emit(home, sid(572), wt);
    await scan(cfg(home));
    assert.equal(session(home, sid(572)).project_id, "git:example.com/other/new-app");
    const ledger = JSON.parse(readFileSync(join(home.data, "repo-ledger.json"), "utf8"));
    assert.equal(ledger[wt], null);

    rmSync(wt, { recursive: true, force: true });
    emit(home, sid(573), wt);
    await scan(cfg(home));
    assert.equal(session(home, sid(573)).project_id, null);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("reverse .git/worktrees/*/gitdir recovers rm-rf worktree before first scan and combines weights", async () => {
  const scratchBase = join(dirname(fileURLToPath(import.meta.url)), ".scratch");
  mkdirSync(scratchBase, { recursive: true });
  const scratch = mkdtempSync(join(scratchBase, "revwt-"));
  const home = makeHome();
  try {
    const hub = repo(join(scratch, "hub"), "https://example.com/hub/hub.git");
    const main = repo(join(scratch, "app"), "https://example.com/team/app.git");
    const wt = join(scratch, "app-wt-gone");
    const gd = join(main, ".git", "worktrees", "wt1");
    mkdirSync(gd, { recursive: true });
    writeFileSync(join(gd, "commondir"), "../..\n");
    writeFileSync(join(gd, "gitdir"), `${join(wt, ".git")}\n`);
    // Worktree is deleted before llmtop ever scans; main repo still holds gitdir.
    emit(home, sid(575), main);
    emit(home, sid(576), wt);
    emit(home, sid(577), hub, [main, main, wt, wt, wt, hub, hub, hub, hub]);
    await scan(cfg(home));
    assert.equal(session(home, sid(576)).project_id, "git:example.com/team/app");
    assert.equal(session(home, sid(577)).project_id, "git:example.com/team/app");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("deleted cwd uses Codex repo_url safely while still yielding to target repo", async () => {
  const home = makeHome();
  const codexRoot = join(home.dir, "codex");
  const writeCodex = (id, cwd, repoUrl, edits = []) => {
    const p = join(codexRoot, "2026", "11", "01", `rollout-${id}.jsonl`);
    mkdirSync(dirname(p), { recursive: true });
    const lines = [
      { type: "session_meta", timestamp: "2026-11-01T01:00:00Z", payload: { id, cwd, git: { repository_url: repoUrl } } },
      { type: "event_msg", timestamp: "2026-11-01T01:00:05Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10, output_tokens: 5 } } } },
      ...edits.map((dir) => ({
        type: "response_item", timestamp: "2026-11-01T01:00:10Z",
        payload: { type: "function_call", name: "apply_patch", arguments: `*** Begin Patch\n*** Update File: ${join(dir, "a.ts")}\n*** End Patch` },
      })),
    ];
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  const c = { ...cfg(home), providers: { ...cfg(home).providers, codex: { transcripts: codexRoot } } };
  const target = repo(join(home.dir, "target", "dashboard"), "https://example.com/target/dashboard.git");
  writeCodex(sid(580), join(home.dir, "gone-wt"), "git@example.com:team/app.git");
  writeCodex(sid(581), join(home.dir, "gone-hub", "dashboard"), "https://example.com/hub/dashboard.git", [target, target, target]);
  await scan(c);
  assert.equal(session(home, sid(580)).project_id, "git:example.com/team/app");
  assert.equal(session(home, sid(581)).project_id, "git:example.com/target/dashboard");
});

test("Claude Bash git push and gh pr create outputs recover deleted worktree identity conservatively", async () => {
  const home = makeHome();
  const emitBash = (id, cwd, cmds) => writeTranscript(home.transcripts, "synthetic", id, [
    user("2026-11-01T01:00:00Z", "ship it", { cwd }),
    ...cmds.flatMap(([cmd, out], i) => [
      assistant("2026-11-01T01:00:05Z", `${id}-a-${i}`, { input_tokens: 10, output_tokens: 5 }, {
        rec: { cwd }, content: [{ type: "tool_use", id: `${id}-t-${i}`, name: "Bash", input: { command: cmd } }],
      }),
      user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: `${id}-t-${i}`, content: out }], { cwd }),
    ]),
  ]);

  emitBash(sid(590), join(home.dir, "gone-push"), [["git push -u origin feat", "To git@example.com:team/app.git\n * [new branch] feat -> feat"]]);
  emitBash(sid(591), join(home.dir, "gone-pr"), [["gh pr create --fill", "https://example.com/team/app/pull/42"]]);
  emitBash(sid(592), join(home.dir, "gone-fork"), [
    ["gh pr create --fill", "https://example.com/fork/app/pull/43"],
    ["git push origin feat", "To https://example.com/upstream/app.git\n * [new branch] feat -> feat"],
  ]);
  emitBash(sid(593), join(home.dir, "gone-amb"), [
    ["git push origin a", "To git@example.com:team/a.git\n * [new branch] a -> a"],
    ["git push origin b", "To git@example.com:team/b.git\n * [new branch] b -> b"],
  ]);
  await scan(cfg(home));
  assert.equal(session(home, sid(590)).project_id, "git:example.com/team/app");
  assert.equal(session(home, sid(591)).project_id, "git:example.com/team/app");
  assert.equal(session(home, sid(592)).project_id, "git:example.com/upstream/app");
  assert.equal(session(home, sid(593)).project_id, null);
});

test("Claude push/PR parser state persists across incremental scans and matches rebuild", async () => {
  const home = makeHome();
  const appendStep = (id, cwd, records, append = false) => writeTranscript(home.transcripts, "synthetic", id, records, { append });

  // Case 1: push A in scan 1, push B in scan 2 -> ambiguous (null), matching rebuild.
  const id1 = sid(595);
  const cwd1 = join(home.dir, "gone-split-push");
  appendStep(id1, cwd1, [
    user("2026-11-01T01:00:00Z", "push a", { cwd: cwd1 }),
    assistant("2026-11-01T01:00:05Z", `${id1}-a0`, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: cwd1 }, content: [{ type: "tool_use", id: `${id1}-t0`, name: "Bash", input: { command: "git push origin a" } }],
    }),
    user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: `${id1}-t0`, content: "To git@example.com:team/a.git\n * [new branch] a -> a" }], { cwd: cwd1 }),
  ]);

  // Case 2: push upstream in scan 1, fork PR in scan 2 -> push wins (upstream), matching rebuild.
  const id2 = sid(596);
  const cwd2 = join(home.dir, "gone-split-fork");
  appendStep(id2, cwd2, [
    user("2026-11-01T01:00:00Z", "push upstream", { cwd: cwd2 }),
    assistant("2026-11-01T01:00:05Z", `${id2}-a0`, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: cwd2 }, content: [{ type: "tool_use", id: `${id2}-t0`, name: "Bash", input: { command: "git push upstream feat" } }],
    }),
    user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: `${id2}-t0`, content: "To https://example.com/upstream/app.git\n * [new branch] feat -> feat" }], { cwd: cwd2 }),
  ]);

  // Case 3: tool_use in scan 1, tool_result in scan 2 -> recovers repo on scan 2.
  const id3 = sid(597);
  const cwd3 = join(home.dir, "gone-split-call");
  appendStep(id3, cwd3, [
    user("2026-11-01T01:00:00Z", "push pending", { cwd: cwd3 }),
    assistant("2026-11-01T01:00:05Z", `${id3}-a0`, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: cwd3 }, content: [{ type: "tool_use", id: `${id3}-t0`, name: "Bash", input: { command: "git push origin feat" } }],
    }),
  ]);

  await scan(cfg(home));
  assert.equal(session(home, id1).project_id, "git:example.com/team/a");
  assert.equal(session(home, id2).project_id, "git:example.com/upstream/app");
  assert.equal(session(home, id3).project_id, null);

  appendStep(id1, cwd1, [
    assistant("2026-11-01T01:01:05Z", `${id1}-a1`, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: cwd1 }, content: [{ type: "tool_use", id: `${id1}-t1`, name: "Bash", input: { command: "git push origin b" } }],
    }),
    user("2026-11-01T01:01:06Z", [{ type: "tool_result", tool_use_id: `${id1}-t1`, content: "To git@example.com:team/b.git\n * [new branch] b -> b" }], { cwd: cwd1 }),
  ], true);
  appendStep(id2, cwd2, [
    assistant("2026-11-01T01:01:05Z", `${id2}-a1`, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: cwd2 }, content: [{ type: "tool_use", id: `${id2}-t1`, name: "Bash", input: { command: "gh pr create --fill" } }],
    }),
    user("2026-11-01T01:01:06Z", [{ type: "tool_result", tool_use_id: `${id2}-t1`, content: "https://example.com/fork/app/pull/43" }], { cwd: cwd2 }),
  ], true);
  appendStep(id3, cwd3, [
    user("2026-11-01T01:01:06Z", [{ type: "tool_result", tool_use_id: `${id3}-t0`, content: "To git@example.com:team/app.git\n * [new branch] feat -> feat" }], { cwd: cwd3 }),
  ], true);

  await scan(cfg(home));
  const incremental = [session(home, id1), session(home, id2), session(home, id3)];
  assert.equal(incremental[0].project_id, null);
  assert.equal(incremental[1].project_id, "git:example.com/upstream/app");
  assert.equal(incremental[2].project_id, "git:example.com/team/app");

  rmSync(join(home.data, "usage.db"));
  await scan(cfg(home));
  assert.deepEqual([session(home, id1), session(home, id2), session(home, id3)], incremental);
});

test("incremental scan recovers deleted worktree via relative gitdir and survives corrupt ledger", async () => {
  const scratchBase = join(dirname(fileURLToPath(import.meta.url)), ".scratch");
  mkdirSync(scratchBase, { recursive: true });
  const scratch = mkdtempSync(join(scratchBase, "incwt-"));
  const home = makeHome();
  try {
    const main = repo(join(scratch, "app"), "https://example.com/team/app.git");
    emit(home, sid(598), main);
    await scan(cfg(home));
    assert.equal(session(home, sid(598)).project_id, "git:example.com/team/app");

    // Corrupt repo-ledger.json and add a deleted worktree with a relative gitdir pointer.
    writeFileSync(join(home.data, "repo-ledger.json"), "{not-valid-json");
    const wt = join(scratch, "app-wt-rel-gone");
    const gd = join(main, ".git", "worktrees", "wt-rel");
    mkdirSync(gd, { recursive: true });
    writeFileSync(join(gd, "commondir"), "../..\n");
    writeFileSync(join(gd, "gitdir"), "../../../../app-wt-rel-gone/.git\n");

    emit(home, sid(599), wt);
    await scan(cfg(home));
    const inc = session(home, sid(599));
    assert.equal(inc.project_id, "git:example.com/team/app");

    rmSync(join(home.data, "usage.db"));
    await scan(cfg(home));
    assert.deepEqual(session(home, sid(599)), inc);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
