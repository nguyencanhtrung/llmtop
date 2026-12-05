import { resolveProject, projectLabel } from "../vm/projectFilter.ts";
import { effortColor } from "../vm/colors.ts";
import { useEffect, useId, useRef, useState } from "react";
import { DateRange } from "../controls/DateRange.tsx";
import { Search } from "../controls/Search.tsx";
import { Chevron, usePopover } from "../controls/popover.tsx";
import { useDash } from "../dash.ts";
import { dayAdd, slice, type Filter } from "../model.ts";
import type { UrlState } from "../state.ts";
import { choices, FILTER_KEYS, providerForModel, windowFor, type FilterKey } from "../vm/filterChoices.ts";
import { MobileSheet } from "./MobileSheet.tsx";
import { useStyleColors } from "./styleColors.ts";

const empty = { provider: "", project: "", model: "", effort: "", machine: "" };
const labels = { provider: "allProviders", project: "allProjects", model: "allModels", effort: "allEfforts", machine: "allMachines" } as const;
const quickRanges = [["1", "today"], ["7", "d7"], ["14", "d14"], ["30", "d30"], ["all", "all"]] as const;

function resolveFilter(M: ReturnType<typeof useDash>["M"], state: UrlState): Filter {
  return { ...windowFor(M, state), provider: M.providers.indexOf(state.provider), machine: M.machines.indexOf(state.machine), project: resolveProject(M, state.project).index,
    model: M.models.indexOf(state.model), effort: M.efforts.indexOf(state.effort) };
}

function DateChoices({ draft, set }: { draft: UrlState; set: (patch: Partial<UrlState>) => void }) {
  const { M, f, t, L } = useDash();
  const { from, to } = windowFor(M, draft);
  const count = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  const start = dayAdd(from, -count), end = dayAdd(from, -1);

  return (
    <div className="console-date-choices">
      <div className="seg">{quickRanges.map(([value, label]) => <button type="button" key={value} aria-pressed={draft.range === value}
        onClick={() => set({ range: value, from: "", to: "" })}>{t(label)}</button>)}</div>
      <DateRange from={from} to={to} min={M.first} max={M.today} onChange={(from, to) => set({ range: "", from, to })}
        locale={f.locale} weekdays={L.wdShort} label={t("dates")} prevLabel={t("prevMonth")} nextLabel={t("nextMonth")} containFocus />
      <p className="console-hint">{start >= M.first ? L.comparedWith(`${f.dshort(start)} – ${f.dshort(end)}`) : t("noPrev")}</p>
    </div>
  );
}

function ChoiceList({ field, draft, pick }: { field: FilterKey; draft: UrlState; pick: (value: string) => void }) {
  const { M, f, t } = useDash();
  const colors = useStyleColors();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const names = field === "provider" ? M.providers : field === "project" ? M.projects : field === "model" ? M.models : field === "effort" ? M.efforts : M.machines;
  const output = choices(M, resolveFilter(M, draft), field);
  const rows = names.flatMap((name, id) => {
    if (!name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) || !output.has(id)) return [];
    const providerIndex = field === "model" ? colors.modelProviders[id] : -1;
    const family = M.providers.includes(colors.providerNames[providerIndex]) ? colors.providerNames[providerIndex] : "";
    const token = field === "provider" ? colors.providers[colors.providerNames.indexOf(name)] : field === "project" ? colors.projects[id] :
      field === "model" ? colors.models[id] : field === "effort" ? effortColor(id) : "--req-weak";
    return [{ name, value: field === "project" ? M.projectIds[id] : name, family, token, output: output.get(id)! }];
  }).sort((a, b) => a.family.localeCompare(b.family) || b.output - a.output);
  const namesToPick = ["", ...rows.map(({ value }) => value)];
  return (
    <div className="console-choices" onKeyDown={(event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => Math.max(0, Math.min(namesToPick.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
      }
      if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); pick(namesToPick[active]); }
    }}>
      <Search value={query} placeholder={t(field === "model" ? "filterModels" : "search")} clearLabel={t("clear")}
        onChange={(value) => { setActive(0); setQuery(value); }} />
      <button type="button" className="console-choice" aria-pressed={!draft[field]} data-active={active === 0}
        onClick={() => pick("")}>{t(labels[field])}</button>
      {rows.map(({ name, value: choice, family, token, output: value }, i) => (
        <div key={name}>
          {family && family !== rows[i - 1]?.family ? <p className="console-choice-group">{family}</p> : null}
          <button type="button" className="console-choice" aria-pressed={draft[field] === choice} data-active={active === i + 1}
            title={name} onClick={() => pick(choice)}>
            <i className="console-swatch" style={{ background: `var(${token})` }} /><span>{name}</span><b className="num">{f.cmp(value)}</b>
          </button>
        </div>
      ))}
    </div>
  );
}

function FilterSegment({ field, choose }: { field: FilterKey; choose: (field: FilterKey, value: string) => void }) {
  const { M, S, t } = useDash();
  const p = usePopover(true);
  const label = useId();
  return (
    <div className="ctl console-segment" data-filter-key={field} ref={p.root}>
      <button type="button" ref={p.trigger} className={`field pick${S[field] ? " on" : ""}`} aria-haspopup="dialog" aria-expanded={p.open}
        aria-label={t(field)} aria-controls={p.open ? label : undefined} onClick={() => p.setOpen(!p.open)}
        onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); p.setOpen(true); } }}>
        <span className="pv">{(field === "project" ? projectLabel(M, S[field]) : S[field]) || t(labels[field])}</span><Chevron />
      </button>
      {S[field] ? <button type="button" className="console-drop" aria-label={`${t("clear")} ${t(field)}`} onClick={() => choose(field, "")}>×</button> : null}
      {p.open ? <div ref={p.pop} className="pop console-filter-pop" style={p.place} id={label} role="dialog" aria-label={t(field)}>
        <ChoiceList field={field} draft={S} pick={(value) => { choose(field, value); p.close(); }} />
      </div> : null}
    </div>
  );
}

function DateSegment() {
  const { S, M, f, t, set } = useDash();
  const p = usePopover(true);
  const { from, to } = windowFor(M, S);
  const range = quickRanges.find(([value]) => value === S.range);
  return (
    <div className="ctl console-segment" ref={p.root}>
      <button type="button" ref={p.trigger} className="field pick on" aria-haspopup="dialog" aria-expanded={p.open} aria-label={t("dates")}
        onClick={() => p.setOpen(!p.open)} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); p.setOpen(true); } }}>
        <span className="pv">{range ? t(range[1]) : `${f.dshort(from)} – ${f.dshort(to)}`}</span><Chevron />
      </button>
      {p.open ? <div ref={p.pop} className="pop console-filter-pop" style={p.place} role="dialog" aria-label={t("dates")}>
        <DateChoices draft={S} set={(patch) => { set(patch); p.close(); }} />
      </div> : null}
    </div>
  );
}

function AddFilter({ select }: { select: (field: FilterKey, value: string) => void }) {
  const { S, t } = useDash();
  const p = usePopover(true);
  const [field, setField] = useState<"model" | "effort">();
  const available = (["model", "effort"] as const).filter((key) => !S[key]);
  useEffect(() => {
    if (p.open) p.pop.current?.querySelector<HTMLElement>(field ? "input" : "button")?.focus();
  }, [p.open, field]);
  if (!available.length) return null;
  return (
    <div className="ctl console-segment" ref={p.root}>
      <button ref={p.trigger} type="button" className="field pick" aria-haspopup="dialog" aria-expanded={p.open}
        onClick={() => { setField(undefined); p.setOpen(!p.open); }}>{t("addFilter")}</button>
      {p.open ? <div ref={p.pop} className="pop console-filter-pop" style={p.place} role="dialog" aria-label={t("addFilter")}>
        {field ? <><button type="button" className="console-choice" onClick={() => setField(undefined)}>{t("back")}</button>
          <ChoiceList field={field} draft={S} pick={(value) => { select(field, value); p.close(!value); }} /></> :
          available.map((key) => <button type="button" key={key} className="console-choice" onClick={() => setField(key)}>{t(key)}</button>)}
      </div> : null}
    </div>
  );
}

export function ConsoleFilters({ variant = "console", onPalette }: { variant?: "console" | "donut"; onPalette: () => void }) {
  const { M, S, t, L, f, set } = useDash();
  const bar = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<UrlState>();
  const [desktopSearch, setDesktopSearch] = useState(false);
  const [page, setPage] = useState<FilterKey | "dates" | "search">();
  const keys = FILTER_KEYS.filter((key) => (key !== "provider" || M.providers.length > 1) && (key !== "machine" || M.machines.length > 1));
  const count = FILTER_KEYS.filter((key) => S[key]).length;
  const range = quickRanges.find(([value]) => value === S.range);
  const choicePatch = (field: FilterKey, value: string): Partial<UrlState> => {
    const provider = field === "model" && value ? providerForModel(M, M.models.indexOf(value)) : undefined;
    return { [field]: value, ...(provider && M.providers.length > 1 ? { provider } : {}) };
  };
  const applyDraft = () => {
    if (!draft) return;
    const { provider, project, model, effort, machine, range, from, to, q } = draft;
    set({ provider, project, model, effort, machine, range, from, to, ...(page === "search" ? { view: "sessions", q, sessionsBy: "" } : {}) });
    setDraft(undefined);
    setPage(undefined);
  };
  const open = (target?: typeof page) => { setDraft(S); setPage(target); };
  const patch = (value: Partial<UrlState>) => setDraft((current) => current && { ...current, ...value });

  return (
    <>
      <div ref={bar} className="console-filter-bar">
        {variant === "console" ? <span className="console-prompt" aria-hidden="true">❯</span> : null}<DateSegment />
        {keys.filter((key) => variant === "console" || key === "provider" || key === "project" || key === "machine" || S[key]).map((key) =>
          <div className="console-filter-slot" key={key}>{variant === "console" ? <span aria-hidden="true">›</span> : null}
            <FilterSegment field={key} choose={(field, value) => set(choicePatch(field, value))} />
          </div>)}
        {variant === "donut" ? <AddFilter select={(field, value) => {
          set(choicePatch(field, value));
          if (value) requestAnimationFrame(() => bar.current?.querySelector<HTMLButtonElement>(`[data-filter-key="${field}"] .pick`)?.focus());
        }} /> : null}
        {desktopSearch && variant === "donut" ? <Search shortcutTarget value={S.q} placeholder={t("search")} clearLabel={t("clear")}
          onChange={(q) => set({ view: "sessions", q, sessionsBy: "" }, { replace: S.view === "sessions" })} /> :
          <button type="button" className="field" data-dashboard-search aria-haspopup={variant === "console" ? "dialog" : undefined}
            onClick={() => {
              if (variant === "console") onPalette();
              else { setDesktopSearch(true); requestAnimationFrame(() => bar.current?.querySelector("input")?.focus()); }
            }}>{t("search")}</button>}
        <button type="button" className="field" aria-label={t("palette")} onClick={onPalette}>⌘K</button>
        {count ? <button type="button" className="field clearall" onClick={() => set(empty)}>{t("reset")}</button> : null}
      </div>
      <div className="console-filter-mobile">
        <button type="button" className="shell-button" onClick={() => open("dates")}>{range ? t(range[1]) : t("dates")}</button>
        <button type="button" className="shell-button" onClick={() => open()}>{t("filters")}{count ? ` (${count})` : ""}</button>
        <button type="button" className="shell-button" data-dashboard-search onClick={() => open("search")}>{t("search")}</button>
      </div>
      {draft ? <MobileSheet title={page ? t(page) : t("filters")} closeLabel={t("close")} onClose={() => setDraft(undefined)}>
        {page === "dates" ? <DateChoices draft={draft} set={patch} /> : page === "search" ?
          <Search value={draft.q} placeholder={t("search")} clearLabel={t("clear")} onChange={(q) => patch({ q })} /> :
          page ? <ChoiceList key={page} field={page} draft={draft} pick={(value) => patch(choicePatch(page, value))} /> :
          <div className="console-mobile-choices">{keys.map((key) => <button className="shell-button" key={key} onClick={() => setPage(key)}>
            {t(key)} · {(key === "project" ? projectLabel(M, draft[key]) : draft[key]) || t(labels[key])}
          </button>)}<button className="shell-button" onClick={() => patch(empty)}>{t("reset")}</button></div>}
        <div className="console-mobile-submit">
          {page ? <button className="shell-button" onClick={() => setPage(undefined)}>{t("back")}</button> : null}
          <button className="shell-button" onClick={applyDraft}>{page ? t("apply") : L.showSessions(f.int(new Set(slice(M, resolveFilter(M, draft)).map(({ s }) => s)).size))}</button>
        </div>
      </MobileSheet> : null}
    </>
  );
}
