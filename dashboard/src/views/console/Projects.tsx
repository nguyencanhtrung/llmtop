import type { Fact } from "../../model.ts";
import { Projects as RecordProjects } from "../records/Projects.tsx";

export function Projects({ F }: { F: Fact[] }) {
  return <RecordProjects F={F} variant="console" />;
}
