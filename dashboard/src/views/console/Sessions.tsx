import type { Fact } from "../../model.ts";
import { Sessions as RecordSessions } from "../records/Sessions.tsx";

export function Sessions({ F }: { F: Fact[] }) {
  return <RecordSessions F={F} variant="console" />;
}
