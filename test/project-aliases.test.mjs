import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../src/api.mjs";
import { loadConfig, normalizeProjectAliases } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const repo = (root, url) => {
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "config"), `[remote "origin"]\n url = ${url}\n`);
  return root;
};
const emit = (home, id, cwd, tokens = 10) => writeTranscript(home.transcripts, "synthetic", id, [
  user("2026-11-01T01:00:00Z", "synthetic", { cwd }),
  assistant("2026-11-01T01:01:00Z", `${id}-msg`, { input_tokens: tokens, output_tokens: 5 }, { rec: { cwd } }),
]);
const writeCfg = (home, extra = {}) => writeFileSync(home.config, JSON.stringify({
  providers: { claude: { transcripts: home.transcripts }, codex: { transcripts: join(home.dir, "codex") }, agy: { transcripts: join(home.dir, "agy") } },
  data: home.data,
  timeZone: "UTC",
  ...extra,
}));
async function apiGet(api, path) {
  let code = 0, body = "";
  const res = {
    writeHead(c) { code = c; return res; },
    end(b = "") { body = b; },
  };
  await api({ method: "GET", url: path, headers: { host: "127.0.0.1:4310" } }, res);
  return { code, json: JSON.parse(body) };
}

test("normalizeProjectAliases validates IDs and enforces deterministic one-level mappings", () => {
  assert.deepEqual(normalizeProjectAliases(undefined), {});
  assert.deepEqual(normalizeProjectAliases({
    "git:gitlab.com/team/app": "git:github.com/team/app",
    "unknown:devbox:app": "git:github.com/team/app",
    "unknown:local:%40scope%2Fpkg": "git:github.com/team/app",
  }), {
    "git:gitlab.com/team/app": "git:github.com/team/app",
    "unknown:devbox:app": "git:github.com/team/app",
    "unknown:local:%40scope%2Fpkg": "git:github.com/team/app",
  });
  for (const [label, bad, pattern] of [
    ["non-object", ["a"], /must be an object/],
    ["bare name", { app: "git:github.com/team/app" }, /invalid source project ID/],
    ["none:", { "none:": "git:github.com/team/app" }, /invalid source project ID/],
    ["wildcard", { "git:github.com/team/*": "git:github.com/team/app" }, /invalid source project ID/],
    ["credential", { "git:user:secret@github.com/team/app": "git:github.com/team/app" }, /invalid source project ID/],
    ["unknown url credential", { "unknown:local:https%3A%2F%2Fuser%3Atok%40github.com%2Fx": "git:github.com/a/b" }, /invalid source project ID/],
    ["unknown userpass", { "unknown:local:user%3Apass%40host": "git:github.com/a/b" }, /invalid source project ID/],
    ["bad target", { "git:gitlab.com/team/app": "bad" }, /invalid canonical project ID/],
    ["self-mapping", { "git:github.com/team/app": "git:github.com/team/app" }, /self-mapping/],
    ["2-cycle", { "git:a.com/x/y": "git:b.com/x/y", "git:b.com/x/y": "git:a.com/x/y" }, /cycle detected/],
    ["chain", { "git:a.com/x/y": "git:b.com/x/y", "git:b.com/x/y": "git:c.com/x/y" }, /chained mapping/],
  ]) {
    assert.throws(() => normalizeProjectAliases(bad), pattern, label);
  }
});

test("projectAliases merges mirrors, old/new paths and source-scoped fallbacks without rescanning", async () => {
  const remote = makeHome(), client = makeHome();
  const gh = repo(join(client.dir, "gh", "app"), "https://github.com/team/app.git");
  const gl = repo(join(client.dir, "gl", "app"), "https://gitlab.com/team/app.git");
  const renamed = repo(join(client.dir, "old", "app"), "https://github.com/team/app-old.git");
  const unmapped = repo(join(client.dir, "other", "app"), "https://github.com/other/app.git");
  const noRemote = join(remote.dir, "local-app");
  mkdirSync(noRemote, { recursive: true });

  emit(client, sid(601), gh, 100);
  emit(client, sid(602), gl, 200);
  emit(client, sid(603), renamed, 300);
  emit(client, sid(604), unmapped, 400);
  // Emit a duplicate of sid(601) on remote to verify deduplication is preserved.
  emit(remote, sid(601), gh, 100);
  emit(remote, sid(605), noRemote, 500);

  await scan(loadConfig(remote.config));
  cpSync(join(remote.data, "archive"), join(client.data, "remotes", "devbox", "archive"), { recursive: true });
  writeCfg(client, { machines: { devbox: { host: "devbox.example" } } });
  await scan(loadConfig(client.config));

  const queryCli = () => JSON.parse(client.run("usage", "--since", "2026-01-01", "--until", "2026-12-31", "--json", "--by", "project").stdout);
  const before = queryCli();
  assert.equal(before.groups[0].rows.length, 5);
  assert.equal(before.total.tokens, 2125);

  const canonical = "git:github.com/team/app";
  const aliases = {
    "git:gitlab.com/team/app": canonical,
    "git:github.com/team/app-old": canonical,
    "unknown:devbox:local-app": canonical,
  };
  const api = createApi(loadConfig(client.config));

  // Edit config.json without running scan: both CLI and running API reflect the merge immediately.
  writeCfg(client, { machines: { devbox: { host: "devbox.example" } }, projectAliases: aliases });
  const merged = queryCli();
  assert.equal(merged.groups[0].rows.length, 2);
  assert.equal(merged.total.tokens, 2125);
  const mergedRow = merged.groups[0].rows.find((r) => r.key === canonical);
  assert.equal(mergedRow.label, "app (github.com/team/app)");
  assert.equal(mergedRow.sessions, 4);
  assert.equal(mergedRow.tokens, 1600);

  const apiMerged = await apiGet(api, "/api/data");
  assert.equal(apiMerged.code, 200);
  assert.deepEqual(apiMerged.json.projectIds, [canonical, "git:github.com/other/app"]);
  assert.deepEqual(apiMerged.json.projects, ["app (github.com/team/app)", "app (github.com/other/app)"]);
  assert.deepEqual(apiMerged.json.projectAliases, aliases);

  const dashRows = buildUsageRows(loadConfig(client.config));
  assert.deepEqual(dashRows.projectIds, apiMerged.json.projectIds);

  // CLI filter using a mapped raw ID resolves to the canonical project.
  const filtered = JSON.parse(client.run("usage", "--since", "2026-01-01", "--until", "2026-12-31", "--json", "--project", "git:gitlab.com/team/app").stdout);
  assert.equal(filtered.project, canonical);
  assert.equal(filtered.total.tokens, 1600);

  // Archived sidecar and SQLite sessions table preserve raw IDs untouched.
  const sidecar = JSON.parse(readFileSync(join(client.data, "archive", "claude", "project-ids.json"), "utf8"));
  assert.equal(sidecar[sid(602)], "git:gitlab.com/team/app");
  const db = new DatabaseSync(join(client.data, "usage.db"));
  try {
    assert.equal(db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sid(602)).project_id, "git:gitlab.com/team/app");
    assert.equal(db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sid(605)).project_id, null);
  } finally {
    db.close();
  }

  // Mapped raw ID whose canonical target has no usage gives an explicit error.
  writeCfg(client, {
    machines: { devbox: { host: "devbox.example" } },
    projectAliases: { "git:gitlab.com/team/unused": "git:github.com/team/absent" },
  });
  const missingTarget = client.run("usage", "--since", "2026-01-01", "--until", "2026-12-31", "--json", "--project", "git:gitlab.com/team/unused");
  assert.equal(missingTarget.code, 1);
  assert.match(missingTarget.stderr, /maps to git:github\.com\/team\/absent, which has no indexed usage/);

  // Removing aliases splits projects back without rescanning.
  writeCfg(client, { machines: { devbox: { host: "devbox.example" } } });
  const split = queryCli();
  assert.equal(split.groups[0].rows.length, 5);
  const apiSplit = await apiGet(api, "/api/data");
  assert.equal(apiSplit.json.projectIds.length, 5);

  // Merged group keeps the canonical ID's own name even when an alias sorts alphabetically earlier.
  const zeta = repo(join(client.dir, "zeta"), "https://github.com/team/zeta.git");
  const aaa = join(remote.dir, "aaa");
  mkdirSync(aaa, { recursive: true });
  emit(client, sid(610), zeta, 100);
  emit(remote, sid(611), aaa, 200);
  await scan(loadConfig(remote.config));
  cpSync(join(remote.data, "archive"), join(client.data, "remotes", "devbox", "archive"), { recursive: true });
  writeCfg(client, {
    machines: { devbox: { host: "devbox.example" } },
    projectAliases: { "unknown:devbox:aaa": "git:github.com/team/zeta" },
  });
  await scan(loadConfig(client.config));
  const zetaRows = queryCli().groups[0].rows;
  assert.equal(zetaRows.find((r) => r.key === "git:github.com/team/zeta").label, "zeta");
});
