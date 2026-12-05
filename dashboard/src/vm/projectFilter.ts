import type { Model } from "../model.ts";

// IDs take precedence over legacy names. -2 deliberately matches no project.
export function resolveProject(M: Pick<Model, "projectIds" | "projectNames" | "projectAllNames">, value: string) {
  if (!value) return { index: -1 };
  const index = M.projectIds.indexOf(value);
  if (index >= 0) return { index };
  const nameSets = M.projectAllNames ?? M.projectNames.map((n) => [n]);
  const matches = nameSets.flatMap((names, i) => names.includes(value) ? [i] : []);
  if (matches.length === 1) return { index: matches[0], migrated: M.projectIds[matches[0]] };
  return { index: -2, error: matches.length ? "projectAmbiguous" as const : "projectUnknown" as const };
}

export function projectLabel(M: Pick<Model, "projectIds" | "projects">, value: string) {
  return M.projects[M.projectIds.indexOf(value)] ?? value;
}
