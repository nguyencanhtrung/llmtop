import { useDash } from "../dash.ts";
import { mainLevel, sessionRows, type Session } from "../model.ts";
import { MobileSheet } from "../shell/MobileSheet.tsx";
import { toUrl } from "../state.ts";
import { findSessionIndex, sessionKey, sessionReference } from "../vm/sessionDetail.ts";
import "./session-detail.css";

export function SessionLink({ session }: { session: Session }) {
  const { M, S, f, set, t } = useDash();
  const title = session.title || t("untitled");
  const key = sessionKey(session);
  const label = [title, M.projects[session.p], f.startText(session), key].filter(Boolean).join(" · ");
  return <a className="session-link" title={label} aria-label={label} aria-haspopup="dialog"
    href={toUrl({ ...S, session: key })} onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      set({ session: key });
    }}>{title}</a>;
}

export function SessionDetail({ sessionKey: key, onClose }: { sessionKey: string; onClose: () => void }) {
  const { M, f, t } = useDash();
  const index = findSessionIndex(M.sessions, key);
  const session = M.sessions[index];
  const facts = session ? M.facts.filter(({ s }) => s === index) : [];
  const totals = sessionRows(M, facts)[0];
  const daily = new Map<string, number>();
  for (const { d, o } of facts) daily.set(d, (daily.get(d) ?? 0) + o);
  const dash = "—";
  const effort = session?.runs.length ? M.efforts[mainLevel(session.runs)] : undefined;
  const provider = session ? M.providers[session.pr ?? 0] : undefined;
  const costStatus = session?.costState === "estimated" ? t("costEstimated")
    : session?.costState === "incomplete" ? t("costPartial")
    : session?.costState === "unknown" ? t("costUnknown") : "";
  const cost = totals && session?.costState !== "unknown" ? f.usd(totals.c) : dash;
  const cache = totals && (totals.cr + totals.i + totals.cw) > 0 ? f.pct(totals.hit) : dash;
  const fact = (label: string, value: string, note?: string) => (
    <div><dt>{label}</dt><dd>{value}</dd>{note ? <dd className="session-detail-note">{note}</dd> : null}</div>
  );

  return <MobileSheet title={t("sessionDetails")} closeLabel={t("close")} onClose={onClose}>
    {session ? <article className="session-detail">
      <h3>{session.title || t("untitled")}</h3>
      <p className="session-detail-meta">{[provider, M.machines.length > 1 ? M.machines[session.mc ?? 0] : "", M.projects[session.p], session.sdk ? "SDK" : "", f.startText(session), sessionReference(M.sessions, session)].filter(Boolean).join(" · ")}</p>
      <p className="session-detail-note">{t("wholeSession")}</p>
      <dl className="session-detail-metrics">
        {fact(t(session.costState === "estimated" ? "estimatedCost" : "cost"), cost, costStatus)}
        {fact(t("out"), totals ? f.int(totals.o) : dash)}
        {fact(t("dur"), f.dur(session.dur))}
        {fact(t("requests"), totals ? f.int(totals.q) : dash)}
        {fact(t("mainModel"), M.models[session.parent] ?? dash)}
        {fact(t("effort"), effort ?? dash)}
        {fact(t("cache"), cache)}
        {fact(t("ctxPerReq"), totals?.q ? f.cmp(totals.ctx) : dash)}
        {fact(t("compactions"), f.int(session.compact))}
        {fact(t("subagents"), f.int(session.subs.length))}
      </dl>
      {daily.size > 1 ? <table className="session-detail-days">
        <caption>{t("dailyTable")}</caption>
        <thead><tr><th scope="col">{t("day")}</th><th scope="col" className="num">{t("out")}</th></tr></thead>
        <tbody>{[...daily].sort(([a], [b]) => a.localeCompare(b)).map(([day, output]) =>
          <tr key={day}><th scope="row">{f.dshort(day)}</th><td className="num">{f.int(output)}</td></tr>
        )}</tbody>
      </table> : null}
    </article> : <p>{t("sessionUnavailable")}</p>}
  </MobileSheet>;
}
