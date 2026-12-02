import { slice, type Fact, type Filter, type Model } from "../model.ts";
import { buildSessionsVM } from "./sessions.ts";
import type { UrlState } from "../state.ts";

export type ScanProgress = {
  reason: "first" | "rebuild" | "update";
  step: "sync" | "find" | "read" | "finish"; // "sync": the registered machines are being copied, before the scan; done and total count machines
  done: number;
  total: number;
  bytes: number;
  totalBytes: number;
};

export function scanShare(progress: ScanProgress | null) {
  if (progress?.step === "finish") return 1;
  if (progress?.step !== "read") return null;
  const share = progress.totalBytes ? progress.bytes / progress.totalBytes : progress.total ? progress.done / progress.total : null;
  return share === null ? null : Math.max(0, Math.min(1, share));
}

export function bootVM(progress: ScanProgress | null, busy: boolean, error?: string) {
  const phase: ScanProgress["step"] | "loading" | "error" = error ? "error" : busy ? progress?.step ?? "find" : "loading";
  // During a sync the counts are machines, not transcripts: the views show none.
  const { status, reason: detail } = errorInfo(error ?? "");
  const scan = phase === "find" || phase === "read" || phase === "finish" ? progress : null;
  return {
    phase,
    reason: scan?.reason ?? "first",
    share: scanShare(scan),
    done: scan?.done ?? null,
    total: scan?.total ?? null,
    mb: scan ? Math.round(scan.bytes / 1e6) : null,
    mbTotal: scan ? Math.round(scan.totalBytes / 1e6) : null,
    status,
    ...(detail && { detail }),
  };
}

export type BootVM = ReturnType<typeof bootVM>;

export function emptyRangeInfo(M: Model, filter: Filter) {
  const dates = slice(M, filter, M.first, M.today).map((fact) => fact.d);
  const last = dates.reduce((last, day) => day > last ? day : last, "");
  if (!last) return { last };
  const earliestAfter = dates.reduce((next, day) => day > filter.to && (!next || day < next) ? day : next, "");
  const latestBefore = dates.reduce((prior, day) => day < filter.from && day > prior ? day : prior, "");
  const distance = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 864e5;
  if (!latestBefore && !earliestAfter) return { last };
  const before = latestBefore && (!earliestAfter || distance(latestBefore, filter.from) <= distance(filter.to, earliestAfter));
  const from = before ? latestBefore : filter.from;
  const to = before ? filter.to : earliestAfter;
  return { last, from, to, days: distance(from, to) + 1 };
}

export function searchScope(M: Model, F: Fact[], filter: Filter, S: Pick<UrlState, "q" | "sort" | "dir">) {
  const total = new Set(F.map(({ s }) => s)).size;
  const all = filter.from === M.first && filter.to === M.today ? 0
    : buildSessionsVM(M, slice(M, filter, M.first, M.today), S, 0).total;
  return { total, all };
}

// Keep an error's status and transcript basename. Server messages can contain absolute paths or transcript content.
// Only a 403 keeps its text: it is the server's fixed reason for refusing the request (see src/api.mjs).
export function errorInfo(message: string) {
  const status = /^(?:HTTP\s+)?([45]\d\d)\b/i.exec(message)?.[1];
  const file = /([\p{L}\p{N}_.-]+\.(?:jsonl|json|zst|db))\b/iu.exec(message)?.[1];
  const reason = status === "403" ? message.replace(/^(?:HTTP\s+)?403\s*/i, "") : "";
  return { status, file, ...(reason && { reason }) };
}
