import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel, slice, type Payload } from "./model.ts";
import { resolveProject } from "./vm/projectFilter.ts";
import { paletteFilters, suggestFilters } from "./vm/palette.ts";

const payload = {
  today: "2026-12-01", scanned: "", models: ["model"], providers: ["Codex"],
  projects: ["dashboard · one", "dashboard · two", "unique"],
  projectNames: ["dashboard", "dashboard", "unique"],
  projectIds: ["git:example.com/one/dashboard", "git:example.com/two/dashboard", "git:example.com/unique"],
  types: [], efforts: ["high"], transcripts: 3,
  sessions: [{ p: 0, pr: 0 }, { p: 1, pr: 0 }, { p: 2, pr: 0 }],
  facts: [0, 1, 2].map((s) => [s, "2026-12-01", 0, 0, 0, 0, 1, 0, (s + 1) * 100]),
  subagents: [], tools: [], skills: [], skillSources: {}, compactions: [], context: [], edges: [], points: [], fires: {},
} as unknown as Payload;

test("project IDs stay distinct and survive label changes; legacy names resolve conservatively", () => {
  const M = buildModel(payload);
  assert.deepEqual(resolveProject(M, payload.projectIds![1]), { index: 1 });
  assert.deepEqual(resolveProject(M, "unique"), { index: 2, migrated: payload.projectIds![2] });
  assert.deepEqual(resolveProject(M, "dashboard"), { index: -2, error: "projectAmbiguous" });
  assert.deepEqual(resolveProject(M, "missing"), { index: -2, error: "projectUnknown" });
  assert.equal(resolveProject(buildModel({ ...payload, projects: ["changed one", "changed two", "renamed"] }), payload.projectIds![1]).index, 1);
  const filter = { from: M.today, to: M.today, provider: -1, machine: -1, model: -1, effort: -1, project: -2 };
  assert.equal(slice(M, filter).length, 0);
  assert.equal(slice(M, { ...filter, project: 1 })[0].o, 200);
  const suggestions = suggestFilters(paletteFilters(M), "project:dashboard");
  assert.deepEqual(suggestions, [[{ key: "project", value: payload.projectIds![0] }], [{ key: "project", value: payload.projectIds![1] }]]);
});

test("old embed payloads retain name filtering without new metadata", () => {
  const { projectIds, projectNames, ...legacy } = payload;
  const M = buildModel(legacy);
  assert.deepEqual(resolveProject(M, "unique"), { index: 2 });
});

test("projectAllNames resolves secondary checkout names and detects cross-ID ambiguity", () => {
  const M = buildModel({
    ...payload,
    projectNames: ["dash-fork", "dashboard", "unique"],
    projectAllNames: [["dash-fork", "dashboard"], ["dashboard"], ["unique"]],
  });
  assert.deepEqual(resolveProject(M, "dash-fork"), { index: 0, migrated: payload.projectIds![0] });
  assert.deepEqual(resolveProject(M, "dashboard"), { index: -2, error: "projectAmbiguous" });
});

test("projectAliases resolves mapped raw IDs to their canonical ID", () => {
  const M = buildModel({
    ...payload,
    projectAliases: {
      "git:gitlab.example/one/dashboard": payload.projectIds![0],
      "git:gitlab.example/missing/repo": "git:example.com/missing/repo",
    },
  });
  assert.deepEqual(resolveProject(M, "git:gitlab.example/one/dashboard"), { index: 0, migrated: payload.projectIds![0] });
  assert.deepEqual(resolveProject(M, "git:gitlab.example/missing/repo"), { index: -2, error: "projectUnknown" });
});
