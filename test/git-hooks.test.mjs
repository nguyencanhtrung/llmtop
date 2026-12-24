import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MARK = "SYNTHETIC-LEAK";

// Stands in for gitleaks, which CI does not have: it reads the same git output for the same options, exits 1 on MARK in
// an added line, and like the real one logs a failed git call as ERR and exits 0.
const GITLEAKS = `#!/bin/sh
redact=; verbose=; mode=
for a; do
  case $a in
    --redact) redact=1 ;;
    --verbose) verbose=1 ;;
    --staged) mode=staged ;;
    --log-opts=*) mode=log; opts=\${a#--log-opts=} ;;
  esac
done
case $mode in
  staged) out=$(git diff -U0 --staged) ;;
  log) out=$(git log -p -U0 $opts) ;;
  *) exit 2 ;;
esac || { echo "9:00AM ERR error=\\"stderr is not empty\\""; echo "9:00AM INF no leaks found"; exit 0; }
echo "$out" | grep -q '^+.*${MARK}' || exit 0
[ -n "$verbose" ] || { echo "leaks found: 1"; exit 1; }
[ -n "$redact" ] && echo "Secret: REDACTED" || echo "Secret: ${MARK}"
exit 1
`;

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo"), bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), GITLEAKS);
  chmodSync(join(bin, "gitleaks"), 0o755);
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  // The global config written below is the test's own, also when this file runs without isolate-env.mjs.
  Object.assign(env, { HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
  const run = (cmd, args, cwd = repo, extra = {}) => {
    const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: "utf8" });
    assert.ifError(r.error);
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const git = (...args) => run("git", args);
  const ok = (...args) => {
    const r = git(...args);
    assert.equal(r.status, 0, `git ${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  run("git", ["init", "-q", "--bare", "origin.git"], dir);
  run("git", ["init", "-q", "-b", "main", "repo"], dir);
  ok("remote", "add", "origin", "../origin.git");
  // A global identity, as on a real machine: git itself never stops the commit for a missing email.
  ok("config", "--global", "user.name", "Test");
  ok("config", "--global", "user.email", "global@example.com");
  ok("config", "user.email", "local@example.com");
  cpSync(join(ROOT, ".githooks"), join(repo, ".githooks"), { recursive: true });
  cpSync(join(ROOT, "Makefile"), join(repo, "Makefile"));
  const make = run("make", ["hooks"]);
  assert.equal(make.status, 0, make.out);
  const write = (name, text) => { writeFileSync(join(repo, name), text); ok("add", name); };
  const blocked = (r, why) => { assert.notEqual(r.status, 0, r.out); assert.match(r.out, why); };
  // A commit made without the hooks, as before they were enabled.
  const unchecked = (name, text) => { write(name, text); ok("commit", "-q", "--no-verify", "-m", name); };
  write("a.txt", "one\n");
  ok("commit", "-qm", "first");
  ok("push", "-q", "origin", "main");
  return { dir, bin, repo, run, git, ok, write, blocked, unchecked };
}

test("a hook in the working tree never runs", (t) => {
  const { repo, ok } = setup(t);
  // As a pull request could: a hook that git runs on checkout.
  const hook = join(repo, ".githooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\ntouch ran\n");
  chmodSync(hook, 0o755);
  ok("checkout", "-qb", "side");
  assert.equal(existsSync(join(repo, "ran")), false);
});

test("pre-commit needs an email set for the clone", (t) => {
  const { git, ok, write, blocked } = setup(t);
  ok("config", "--local", "--unset", "user.email");
  write("b.txt", "two\n");
  blocked(git("commit", "-qm", "b"), /no email set for this clone/);
  ok("config", "user.email", "local@example.com");
  ok("commit", "-qm", "b");
});

test("pre-commit stops whitespace errors and conflict markers", (t) => {
  const { git, ok, write, blocked } = setup(t);
  write("b.txt", "two \n");
  blocked(git("commit", "-qm", "b"), /trailing whitespace/);
  write("b.txt", "<<<<<<< ours\n");
  blocked(git("commit", "-qm", "b"), /conflict marker/);
  write("b.txt", "two\n");
  ok("commit", "-qm", "b");
});

test("pre-commit stops a staged secret and prints it redacted", (t) => {
  const { repo, git, ok, write, blocked } = setup(t);
  write("b.txt", `${MARK}\n`);
  const r = git("commit", "-qm", "b");
  blocked(r, /REDACTED/);
  assert.doesNotMatch(r.out, new RegExp(MARK));
  // The whitespace check would print this line as it is.
  write("b.txt", `${MARK} \n`);
  const both = git("commit", "-qm", "b");
  blocked(both, /REDACTED/);
  assert.doesNotMatch(both.out, new RegExp(MARK));
  ok("rm", "-qf", "b.txt");
  // commit -a hands the hook an index of its own.
  writeFileSync(join(repo, "a.txt"), `${MARK}\n`);
  blocked(git("commit", "-qam", "a"), /REDACTED/);
});

test("the hooks run in a linked worktree, also on a branch without .githooks", (t) => {
  const { dir, ok, run, blocked } = setup(t);
  ok("worktree", "add", "-q", "-b", "side", "../side");
  const side = join(dir, "side");
  writeFileSync(join(side, "b.txt"), `${MARK}\n`);
  run("git", ["add", "b.txt"], side);
  blocked(run("git", ["commit", "-qm", "b"], side), /REDACTED/);
});

test("pre-push stops a secret in any commit the remote lacks", (t) => {
  const { git, ok, write, blocked, unchecked } = setup(t);
  unchecked("b.txt", `${MARK}\n`);
  ok("rm", "-q", "b.txt");
  ok("commit", "-qm", "remove it");
  const r = git("push", "origin", "main");
  blocked(r, /REDACTED/);
  assert.doesNotMatch(r.out, new RegExp(MARK));
  blocked(git("push", "origin", "main:new-branch"), /REDACTED/);
  ok("tag", "-a", "v1", "-m", "v1");
  blocked(git("push", "origin", "v1"), /REDACTED/);
  // The clean ref comes first: every ref is scanned, not only the first.
  blocked(git("push", "origin", "origin/main:refs/heads/clean", "main:refs/heads/leaky"), /REDACTED/);
  ok("checkout", "-qb", "good", "origin/main");
  write("c.txt", "three\n");
  ok("commit", "-qm", "c");
  ok("push", "-q", "origin", "good");
});

test("pre-push stops the global email in commits git makes without pre-commit", (t) => {
  const { git, ok, write, blocked } = setup(t);
  const why = /email of the global git config/;
  ok("checkout", "-qb", "side");
  write("b.txt", "two\n");
  ok("commit", "-qm", "b");
  ok("checkout", "-q", "main");
  ok("config", "--local", "--unset", "user.email");
  ok("merge", "-q", "--no-ff", "--no-edit", "side");
  blocked(git("push", "origin", "main"), why);
  // Setting the email later does not clear the commit already made.
  ok("config", "user.email", "local@example.com");
  blocked(git("push", "origin", "main"), why);
  // Only the committer is the global email here, then only the author.
  ok("-c", "user.email=global@example.com", "commit", "-q", "--amend", "--no-edit", "--author", "Other <other@example.com>");
  blocked(git("push", "origin", "main"), why);
  ok("commit", "-q", "--amend", "--no-edit", "--author", "Test <global@example.com>");
  blocked(git("push", "origin", "main"), why);
  // Someone else's email is fine, and so is the global one when the clone chose it.
  ok("commit", "-q", "--amend", "--no-edit", "--author", "Other <other@example.com>");
  ok("push", "-q", "origin", "main");
  ok("config", "user.email", "global@example.com");
  write("c.txt", "three\n");
  ok("commit", "-qm", "c");
  ok("push", "-q", "origin", "main");
});

test("pre-push stops the global email in an annotated tag and in a global author.email", (t) => {
  const { git, ok, write, blocked } = setup(t);
  const why = /email of the global git config/;
  ok("config", "--local", "--unset", "user.email");
  ok("tag", "-a", "v1", "-m", "v1");
  blocked(git("push", "origin", "v1"), why);
  ok("config", "user.email", "local@example.com");
  ok("tag", "-f", "-a", "v1", "-m", "tagger X <global@example.com> 1 +0000");
  ok("push", "-q", "origin", "v1");
  ok("config", "--global", "author.email", "author@example.com");
  write("b.txt", "two\n");
  ok("commit", "-qm", "b");
  blocked(git("push", "origin", "main"), why);
  // What the message advises; then the global address is fine once the clone chose it.
  ok("config", "author.email", "local@example.com");
  ok("commit", "-q", "--amend", "--no-edit", "--reset-author");
  ok("push", "-q", "origin", "main");
  ok("config", "author.email", "author@example.com");
  ok("commit", "-q", "--allow-empty", "-m", "c");
  ok("push", "-q", "origin", "main");
});

test("pre-push accepts a global email that a remote already has", (t) => {
  const { ok, write } = setup(t);
  ok("-c", "user.email=global@example.com", "commit", "-q", "--allow-empty", "--no-verify", "-m", "old");
  ok("push", "-q", "--no-verify", "origin", "main");
  write("b.txt", "two\n");
  ok("commit", "-qm", "b");
  // By URL the remote has no name, so only the refs of the other remotes tell what is public.
  ok("push", "-q", "../origin.git", "main:by-url");
  ok("push", "-q", "origin", "main");
});

test("the scans do not depend on the user's color settings", (t) => {
  const { git, ok, write, blocked } = setup(t);
  for (const key of ["color.ui", "color.diff"]) {
    ok("config", key, "always");
    write("b.txt", `${MARK}\n`);
    blocked(git("commit", "-qm", "b"), /REDACTED/);
    ok("commit", "-q", "--no-verify", "-m", "b");
    blocked(git("push", "origin", "main"), /REDACTED/);
    ok("reset", "-q", "--hard", "origin/main");
    ok("config", "--unset", key);
  }
});

test("pre-push stops a secret added by a merge commit itself", (t) => {
  const { git, ok, write, blocked } = setup(t);
  ok("checkout", "-qb", "side");
  write("b.txt", "two\n");
  ok("commit", "-qm", "b");
  ok("checkout", "-q", "main");
  ok("merge", "-q", "--no-ff", "--no-commit", "side");
  write("b.txt", `${MARK}\n`);
  ok("commit", "-q", "--no-verify", "-m", "merge");
  blocked(git("push", "origin", "main"), /REDACTED/);
});

test("pre-push leaves alone what the remote already has, and deletions", (t) => {
  const { bin, ok, write, unchecked } = setup(t);
  unchecked("b.txt", `${MARK}\n`);
  ok("push", "-q", "--no-verify", "origin", "main");
  write("c.txt", "three\n");
  ok("commit", "-qm", "c");
  ok("push", "-q", "origin", "main", "main:old");
  rmSync(join(bin, "gitleaks"));
  ok("push", "-q", "origin", "--delete", "old");
});

test("pre-push scans what another remote already has", (t) => {
  const { dir, run, git, ok, blocked, unchecked } = setup(t);
  run("git", ["init", "-q", "--bare", "private.git"], dir);
  ok("remote", "add", "private", "../private.git");
  unchecked("b.txt", `${MARK}\n`);
  ok("push", "-q", "--no-verify", "private", "main");
  blocked(git("push", "origin", "main"), /REDACTED/);
});

test("both hooks stop when gitleaks is missing or could not scan", (t) => {
  const { bin, git, run, write, blocked, unchecked } = setup(t);
  unchecked("b.txt", "two\n");
  write("c.txt", "three\n");
  // An option of the log that git refuses: the stand-in, like gitleaks, then reports no leaks and exits 0.
  const failing = GITLEAKS.replace("git diff -U0", "git diff --no-such-option").replace("git log -p", "git log --no-such-option");
  writeFileSync(join(bin, "gitleaks"), failing);
  blocked(git("commit", "-qm", "c"), / ERR /);
  blocked(git("push", "origin", "main"), / ERR /);
  // Only the tools the hooks call, so that a gitleaks installed on this machine is not found.
  rmSync(join(bin, "gitleaks"));
  for (const tool of ["awk", "dirname", "git", "sed", "sh"]) {
    const path = run("sh", ["-c", `command -v ${tool}`]).out.trim();
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec '${path}' "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const only = (...args) => run(join(bin, "git"), args, undefined, { PATH: bin });
  blocked(only("commit", "-qm", "c"), /gitleaks is not installed/);
  blocked(only("push", "origin", "main"), /gitleaks is not installed/);
});
