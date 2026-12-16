import { resolveProject } from "./vm/projectFilter.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import lockupLight from "../../docs/brand/svg/llmtop-lockup.svg";
import lockupDark from "../../docs/brand/svg/llmtop-lockup-reversed.svg";
import { getJson } from "./api.ts";
import { DateRange } from "./controls/DateRange.tsx";
import { Select } from "./controls/Select.tsx";
import { DashContext, type Dash } from "./dash.ts";
import { labelOf, type Extra } from "./extra.ts";
import { makeFmt } from "./format.ts";
import { T, type Key, type Lang } from "./i18n.tsx";
import { buildModel, dayAdd, days, slice, type AutoScanSettings, type Filter, type Payload } from "./model.ts";
import { parseUrl, toUrl, VIEWS, type UrlState, type View } from "./state.ts";
import { ConsoleFilters } from "./shell/ConsoleFilters.tsx";
import { StyleColorsContext } from "./shell/styleColors.ts";
import { Palette, ShortcutHelp, ShortcutHint } from "./shell/Palette.tsx";
import { useShortcuts } from "./shell/useShortcuts.ts";
import { Boot, EmptyRange, MachineStatus, NoProviders, ScanError } from "./shell/SpecialStates.tsx";
import { FILTER_KEYS, type FilterKey } from "./vm/filterChoices.ts";
import type { ScanProgress } from "./vm/specialStates.ts";
import { Header } from "./shell/Header.tsx";
import { Settings } from "./shell/Settings.tsx";
import { SessionDetail } from "./views/SessionDetail.tsx";
import { readHiddenProviders, readLanguage, readStyle, readTheme, store, visibleModel, visibleOptions, type Style } from "./shell/preferences.ts";
import { buildColorVM } from "./vm/colors.ts";
import { Activity as ClassicActivity } from "./views/classic/Activity.tsx";
import { Activity as ConsoleActivity } from "./views/console/Activity.tsx";
import { Activity as DonutActivity } from "./views/donut/Activity.tsx";
import { Context as ClassicContext } from "./views/classic/Context.tsx";
import { Context as ConsoleContext } from "./views/console/Context.tsx";
import { Context as DonutContext } from "./views/donut/Context.tsx";
import { Models as ClassicModels } from "./views/classic/Models.tsx";
import { Models as ConsoleModels } from "./views/console/Models.tsx";
import { Models as DonutModels } from "./views/donut/Models.tsx";
import { Overview as ClassicOverview } from "./views/classic/Overview.tsx";
import { Overview as ConsoleOverview } from "./views/console/Overview.tsx";
import { Overview as DonutOverview } from "./views/donut/Overview.tsx";
import { Projects as ClassicProjects } from "./views/classic/Projects.tsx";
import { Projects as ConsoleProjects } from "./views/console/Projects.tsx";
import { Projects as DonutProjects } from "./views/donut/Projects.tsx";
import { Sessions as ClassicSessions } from "./views/classic/Sessions.tsx";
import { Sessions as ConsoleSessions } from "./views/console/Sessions.tsx";
import { Sessions as DonutSessions } from "./views/donut/Sessions.tsx";
import { Subagents as ClassicSubagents } from "./views/classic/Subagents.tsx";
import { Subagents as ConsoleSubagents } from "./views/console/Subagents.tsx";
import { Subagents as DonutSubagents } from "./views/donut/Subagents.tsx";
import { Quota } from "./views/quota/Quota.tsx";

const classicViews = { Activity: ClassicActivity, Context: ClassicContext, Models: ClassicModels, Overview: ClassicOverview, Projects: ClassicProjects, Sessions: ClassicSessions, Subagents: ClassicSubagents };
const consoleViews = { Activity: ConsoleActivity, Context: ConsoleContext, Models: ConsoleModels, Overview: ConsoleOverview, Projects: ConsoleProjects, Sessions: ConsoleSessions, Subagents: ConsoleSubagents };

const donutViews = { Activity: DonutActivity, Context: DonutContext, Models: DonutModels, Overview: DonutOverview, Projects: DonutProjects, Sessions: DonutSessions, Subagents: DonutSubagents };

const ICON: Record<string, string> = {
  overview: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  projects: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  sessions: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  models: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  subagents: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="12" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.5 6H12v12H8.5M12 12h3.5"/>',
  quota: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  context: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-6"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/>',
};
const Icon = ({ name, markup }: { name?: string; markup?: string }) => <svg viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: markup ?? ICON[name!] }} />;

type ScanState = { busy: boolean; syncing?: boolean; added?: { sessions: number; records: number }; error?: string };

// `extra` adds a second navigation section whose views get the same context as the built-in ones.
export function App({ extra }: { extra?: Extra }) {
  const extraIds = useMemo(() => extra?.views.map((v) => v.id) ?? [], [extra]);
  const [url, setUrl] = useState(() => parseUrl(location.pathname, location.search, extraIds));
  const currentUrl = useRef(url);
  const [lang, setLang] = useState(readLanguage);
  const [theme, setTheme] = useState(readTheme);
  const [style, setStyle] = useState(() => readStyle(store.get("llmtop.style")));
  const [hidden, setHidden] = useState(() => readHiddenProviders(store.get("llmtop.hiddenProviders")));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loadError, setLoadError] = useState("");
  const [scan, setScan] = useState<ScanState>({ busy: false });
  const [autoScanBusy, setAutoScanBusy] = useState(false);
  const [autoScanError, setAutoScanError] = useState("");
  const [updated, setUpdated] = useState(false); // the server's version changed since this page loaded (see getJson)
  const [limit, setLimit] = useState(25);
  const L = T[lang];
  const t = useCallback((k: Key) => L[k] as string, [L]);

  useEffect(() => {
    const { documentElement } = document;
    documentElement.lang = lang;
    documentElement.dataset.theme = theme;
    documentElement.dataset.style = style;
  }, [lang, theme, style]);
  useEffect(() => {
    const back = () => {
      const next = parseUrl(location.pathname, location.search, extraIds);
      const previous = currentUrl.current;
      if (next.view !== previous.view || next.q !== previous.q || (next.sessionsBy || "") !== (previous.sessionsBy || "")) setLimit(25);
      currentUrl.current = next;
      setUrl(next);
    };
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  }, [extraIds]);

  useEffect(() => {
    const changed = () => setUpdated(true);
    addEventListener("llmtop:version", changed);
    return () => removeEventListener("llmtop:version", changed);
  }, []);

  // Scans, then reloads the rows in place; the view and filters stay as they are.
  // Only a refresh the user asks for (machines) also syncs the registered machines over ssh; the scan on open does not.
  // Refresh runs the local scan and reloads rows first, then syncs machines and reloads again.
  const scanBusyRef = useRef(false);
  const scanNow = useCallback(async (machines: boolean) => {
    if (scanBusyRef.current) return;
    scanBusyRef.current = true;
    setScan({ busy: true });
    try {
      const local = await getJson<{ sessions: number; records: number }>("/api/scan", { method: "POST" });
      const firstPayload = await getJson<Payload>("/api/data");
      setPayload(firstPayload);
      setLoadError("");
      if (!machines || !firstPayload.machines?.length) {
        setScan({ busy: false, added: local });
        return;
      }
      setScan({ busy: true, syncing: true, added: local });
      const remote = await getJson<{ sessions: number; records: number }>("/api/scan?machines=1", { method: "POST" });
      setPayload(await getJson<Payload>("/api/data"));
      setScan({ busy: false, added: { sessions: local.sessions + remote.sessions, records: local.records + remote.records } });
    } catch (err) {
      setScan({ busy: false, error: (err as Error).message });
    } finally {
      scanBusyRef.current = false;
    }
  }, []);
  const refresh = useCallback(() => scanNow(true), [scanNow]);
  // On open: the last scan's rows at once, then one scan.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    getJson<Payload>("/api/data").then(setPayload, (err: Error) => setLoadError(err.message)).finally(() => scanNow(false));
  }, [scanNow]);

  const full = useMemo(() => payload ? buildModel(payload) : null, [payload]);
  const M = useMemo(() => full && visibleModel(full, hidden), [full, hidden]);
  const colors = useMemo(() => full && { ...buildColorVM(full), providerNames: full.providers }, [full]);
  const providers = useMemo(() => {
    if (!full || !colors) return [];
    const counts = full.providers.map(() => 0);
    for (const session of full.sessions) {
      if (session.pr !== undefined && session.pr >= 0 && session.pr < counts.length) counts[session.pr]++;
    }
    return full.providers.map((name, index) => ({ name, sessions: counts[index], color: colors.providers[index] }))
      .filter(({ sessions }) => sessions > 0);
  }, [full, colors]);
  const f = useMemo(() => makeFmt(lang), [lang]);

  // While a scan runs with nothing to show yet, follow its progress over the transcripts.
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const waiting = scan.busy && (!M || payload?.transcripts === 0);
  useEffect(() => {
    if (!waiting) return setProgress(null);
    const id = setInterval(() => getJson<ScanProgress | null>("/api/scan/progress").then(setProgress, () => {}), 300);
    return () => clearInterval(id);
  }, [waiting]);

  useEffect(() => {
    if (!scan.added) return;
    const timer = setTimeout(() => setScan((state) => ({ ...state, added: undefined })), 4000);
    return () => clearTimeout(timer);
  }, [scan.added]);

  const set = useCallback((patch: Partial<UrlState>, opts: { replace?: boolean } = {}) => {
    const current = currentUrl.current;
    const next = { ...current, ...patch };
    const changedView = next.view !== current.view;
    if (changedView && !("session" in patch)) delete next.session;
    if (changedView || ("q" in patch) || (next.sessionsBy || "") !== (current.sessionsBy || "")) setLimit(25);
    if (changedView) scrollTo(0, 0);
    // A detail opened here has an entry underneath to return to. Shared links can close in place.
    const state = opts.replace ? history.state : next.session && !current.session ? { llmtopOpenedSession: true } : null;
    history[opts.replace ? "replaceState" : "pushState"](state, "", toUrl(next));
    currentUrl.current = next;
    setUrl(next);
  }, []);

  const selectedProject = full ? resolveProject(full, url.project) : undefined;
  useEffect(() => {
    if (selectedProject?.migrated) set({ project: selectedProject.migrated }, { replace: true });
  }, [selectedProject?.migrated, set]);

  const closeSession = () => {
    if (history.state?.llmtopOpenedSession) history.back();
    else set({ session: "" }, { replace: true });
  };

  useEffect(() => {
    if (url.provider && hidden.includes(url.provider)) set({ provider: "" }, { replace: true });
  }, [hidden, url.provider, set]);

  const chooseLanguage = (value: Lang) => { setLang(value); store.set("llmtop.lang", value); };
  const chooseStyle = (value: Style) => { setStyle(value); store.set("llmtop.style", value); };
  const toggleTheme = () => {
    const value = theme === "dark" ? "light" : "dark";
    setTheme(value);
    store.set("llmtop.theme", value);
  };
  const filterOrder = useRef<FilterKey[]>([]);
  const previousUrl = useRef<UrlState | undefined>(undefined);
  const changed = FILTER_KEYS.filter((key) => url[key] !== previousUrl.current?.[key]);
  const order = [...filterOrder.current.filter((key) => !changed.includes(key)), ...changed.filter((key) => url[key])];
  useEffect(() => {
    filterOrder.current = order;
    previousUrl.current = url;
  }, [url]);
  const dropKey = order.at(-1);
  const removeFilter = () => { if (dropKey) set({ [dropKey]: "" }); };
  const showSettings = () => setSettingsOpen(true);
  const updateAutoScan = async (next: AutoScanSettings) => {
    setAutoScanBusy(true);
    setAutoScanError("");
    try {
      const res = await getJson<{ autoScan: AutoScanSettings }>("/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoScan: next }),
      });
      setPayload((cur) => cur ? { ...cur, autoScan: res.autoScan } : cur);
    } catch {
      setAutoScanError(t("autoScanSaveError"));
    } finally {
      setAutoScanBusy(false);
    }
  };
  const showHelp = () => setHelpOpen(true);
  const showPalette = () => setPaletteOpen(true);
  const toggleLanguage = () => chooseLanguage(lang === "vi" ? "en" : "vi");
  const rescan = () => { if (!scan.busy) void refresh(); };
  useShortcuts({
    enabled: Boolean(M) && !waiting,
    modalOpen: settingsOpen || helpOpen || paletteOpen || Boolean(url.session),
    palette: showPalette, help: showHelp, refresh: rescan, settings: showSettings,
    theme: toggleTheme, language: toggleLanguage, view: (view) => set({ view }), removeFilter,
  });

  useEffect(() => {
    if (style === "classic" || !M || scan.busy) return;
    let start: Touch | undefined;
    const touchStart = (event: TouchEvent) => {
      const el = event.target;
      start = matchMedia("(max-width: 639px)").matches && scrollY <= 0 &&
        el instanceof Element && !el.closest("dialog, input, select, button") && event.touches.length === 1 ? event.touches[0] : undefined;
    };
    const touchEnd = (event: TouchEvent) => {
      const end = event.changedTouches[0];
      if (start && end && end.clientY - start.clientY > Math.max(72, Math.abs(end.clientX - start.clientX) * 1.5) && scrollY <= 0) void refresh();
      start = undefined;
    };
    const cancel = () => { start = undefined; };
    addEventListener("touchstart", touchStart, { passive: true });
    addEventListener("touchend", touchEnd, { passive: true });
    addEventListener("touchcancel", cancel, { passive: true });
    return () => {
      removeEventListener("touchstart", touchStart);
      removeEventListener("touchend", touchEnd);
      removeEventListener("touchcancel", cancel);
    };
  }, [M, refresh, scan.busy, style]);

  const toggleProvider = (name: string) => {
    const next = hidden.includes(name) ? hidden.filter((provider) => provider !== name) : [...hidden, name];
    setHidden(next);
    store.set("llmtop.hiddenProviders", JSON.stringify(next));
  };

  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!matchMedia("(max-width: 1100px)").matches) return;
    const nav = navRef.current;
    const active = nav?.querySelector('[aria-current="page"]');
    if (!nav || !active) return;
    const scroller = style === "classic" ? nav.closest<HTMLElement>(".side") : nav;
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
    const { left, right } = active.getBoundingClientRect();
    const bounds = scroller.getBoundingClientRect();
    if (left < bounds.left) scroller.scrollLeft += left - bounds.left;
    else if (right > bounds.right - 16) scroller.scrollLeft += right - bounds.right + 16;
  }, [style, url.view, M, lang]);

  const refreshButton = (
    <button className={`icon refresh${scan.busy ? " busy" : ""}`} onClick={refresh} disabled={scan.busy} aria-label={scan.busy ? t(scan.syncing ? "syncing" : "scanning") : t("refresh")}>
      <Icon name="refresh" />
    </button>
  );

  const brand = <div className="brand"><img className="brand-lockup" src={theme === "dark" ? lockupDark : lockupLight} alt="llmtop" /></div>;
  if (!M || waiting) return <Boot brand={brand} progress={progress} busy={scan.busy}
    error={!scan.busy ? scan.error ?? loadError : ""} retry={refresh} t={t} f={f} />;

  const view: View = url.view;
  const provider = url.provider ? M.providers.indexOf(url.provider) : -1;
  const opts = visibleOptions(M, provider, M !== full);
  const projectIdx = selectedProject?.index ?? -1;
  const projectOptions = projectIdx >= 0 && !opts.projects.includes(projectIdx) ? [...opts.projects, projectIdx] : opts.projects;
  const modelIdx = url.model ? M.models.indexOf(url.model) : -1;
  const effortIdx = url.effort ? M.efforts.indexOf(url.effort) : -1;
  const filter: Filter = {
    from: url.range ? (url.range === "all" ? M.first : dayAdd(M.today, 1 - Number(url.range))) : url.from,
    to: url.range ? M.today : url.to,
    provider,
    machine: M.machines.indexOf(url.machine),
    project: projectIdx,
    model: opts.models.includes(modelIdx) ? modelIdx : -1,
    effort: opts.levels.includes(effortIdx) ? effortIdx : -1,
  };
  const onProviderChange = (v: string) => {
    const nextPr = v ? M.providers.indexOf(v) : -1;
    const nextOpts = visibleOptions(M, nextPr, M !== full);
    const patch: Partial<UrlState> = { provider: v };
    if (url.model && !nextOpts.models.includes(M.models.indexOf(url.model))) patch.model = "";
    if (url.effort && !nextOpts.levels.includes(M.efforts.indexOf(url.effort))) patch.effort = "";
    set(patch);
  };
  const dash: Dash = { M, S: url, filter, lang, L, t, f, limit, more: () => setLimit((n) => n + 25), set };
  const list = days(filter.from, filter.to), F = slice(M, filter);
  const projectFacts = view === "projects" ? slice(M, { ...filter, project: -1 }) : F;
  const ev = extra?.views.find((v) => v.id === view);
  const nav = (k: View) => <button key={k} onClick={() => set({ view: k })} aria-current={view === k ? "page" : undefined}><Icon name={k} />{t(k as Key)}</button>;
  const renderer = style;
  const { Activity, Context, Models, Overview, Projects, Sessions, Subagents } = renderer === "console" ? consoleViews : renderer === "donut" ? donutViews : classicViews;
  const body = ({ overview: () => <Overview F={F} list={list} />, projects: () => <Projects F={projectFacts} />, sessions: () => <Sessions F={F} />, models: () => <Models F={F} />, subagents: () => <Subagents F={F} />, quota: () => <Quota />, activity: () => <Activity F={F} list={list} />, context: () => <Context F={F} list={list} /> } as Record<string, () => ReactNode>)[view]?.();

  const bare = view === "quota" || ev?.filters === false; // views that ignore the date and filter bar
  const classicFilters = renderer === "classic" && !bare ? (
    <div className="filters">
            <div className="seg" role="group">{([["1", "today"], ["7", "d7"], ["14", "d14"], ["30", "d30"], ["all", "all"]] as const).map(([k, l]) => <button key={k} aria-pressed={url.range === k} onClick={() => set({ range: k, from: "", to: "" })}>{t(l)}</button>)}</div>
            <DateRange from={filter.from} to={filter.to} min={M.first} max={M.today} onChange={(from, to) => set({ range: "", from, to })}
              locale={f.locale} weekdays={L.wdShort} label={t("dates")} prevLabel={t("prevMonth")} nextLabel={t("nextMonth")} />
            {M.providers.length > 1 ? <Select label={t("provider")} value={filter.provider < 0 ? "" : url.provider} onChange={onProviderChange} options={[{ value: "", label: t("allProviders") }, ...M.providers.map((n) => ({ value: n, label: n }))]} /> : null}
            <Select label={t("project")} value={projectIdx < 0 ? "" : M.projectIds[projectIdx]} onChange={(v) => set({ project: v })} options={[{ value: "", label: t("allProjects") }, ...projectOptions.map((p) => ({ value: M.projectIds[p], label: M.projects[p] }))]} />
            <Select label={t("model")} value={filter.model < 0 ? "" : url.model} onChange={(v) => set({ model: v })} options={[{ value: "", label: t("allModels") }, ...opts.models.map((m) => ({ value: M.models[m], label: M.models[m] }))]} />
            <Select label={t("effort")} value={filter.effort < 0 ? "" : url.effort} onChange={(v) => set({ effort: v })} options={[{ value: "", label: t("allEfforts") }, ...opts.levels.map((e) => ({ value: M.efforts[e], label: M.efforts[e] }))]} />
            {M.machines.length > 1 ? <Select label={t("machine")} value={filter.machine < 0 ? "" : url.machine} onChange={(v) => set({ machine: v })} options={[{ value: "", label: t("allMachines") }, ...M.machines.map((n) => ({ value: n, label: n }))]} /> : null}
            {filter.provider >= 0 || filter.project >= 0 || filter.model >= 0 || filter.effort >= 0 || filter.machine >= 0 ? <button className="field clearall" onClick={() => set({ provider: "", project: "", model: "", effort: "", machine: "" })}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>{t("reset")}</button> : null}
          </div>
  ) : null;

  const navigation = <>
          <div className="navlabel">{t("usage")}</div>
          <nav className="nav swipe" ref={navRef}>{VIEWS.map(nav)}</nav>
          {extra ? <><div className="navlabel">{labelOf(extra.label, lang)}</div><nav className="nav quiet">{extra.views.map((v) => <button key={v.id} onClick={() => set({ view: v.id })} aria-current={view === v.id ? "page" : undefined}><Icon markup={v.icon} />{labelOf(v.label, lang)}</button>)}</nav></> : null}
  </>;

  return (
    <DashContext.Provider value={dash}>
      <StyleColorsContext.Provider value={colors}>
      <div className="app" data-renderer={renderer}>
          <Header brand={brand} navigation={renderer === "classic" ? classicFilters : <div className="shell-nav swipe">{navigation}</div>} status={scan.busy ? t(scan.syncing ? "syncing" : "scanning") : <>{t("scanned")} {f.scanTime(M.scanned)}{scan.added?.sessions ? <span>{L.scanNew(scan.added.sessions)}</span> : null}</>}
            refresh={refreshButton} lang={lang} theme={theme} themeLabel={t("theme")} settingsLabel={t("settings")}
            onLanguage={toggleLanguage} onTheme={toggleTheme} onSettings={showSettings} help={renderer === "donut" ? showHelp : undefined} helpLabel={t("shortcuts")} />
        {renderer === "classic" ? <aside className="side">
          {brand}
          {navigation}
        </aside> : null}
        <main>
          <div className="wrap">
          <h1 className="view-heading">{ev ? labelOf(ev.label, lang) : t(view as Key)}</h1>
          {bare ? null : renderer === "classic"
            ? <div className="classic-mobile-filters"><ConsoleFilters onPalette={showPalette} /></div>
            : <ConsoleFilters variant={renderer} onPalette={showPalette} />}
          {updated ? <div role="status" className="special-scan-error">
            <strong>{t("updated")}</strong>
            <button type="button" className="shell-button" onClick={() => location.reload()}>{t("reload")}</button>
          </div> : null}
          <MachineStatus />
          {scan.error ? <ScanError error={scan.error} retry={refresh} busy={scan.busy} /> : null}
          {selectedProject?.error ? <div role="alert" className="special-scan-error project-filter-error">
            <p>{t(selectedProject.error)} <strong>{url.project}</strong></p>
            <button type="button" className="shell-button" onClick={() => set({ project: "" })}>{t("clearProjectFilter")}</button>
          </div> : ev ? ev.render() : view === "quota" ? body : !payload?.transcripts ? <NoProviders refresh={refresh} busy={scan.busy} /> :
            view !== "quota" && renderer !== "classic" && !(view === "sessions" && url.q.trim()) && !(view === "projects" ? projectFacts : F).length ? <EmptyRange dropKey={dropKey} /> : body}
          {renderer === "console" ? <ShortcutHint openHelp={showHelp} /> : null}
          </div>
          {url.session && !selectedProject?.error ? <SessionDetail sessionKey={url.session} onClose={closeSession} /> : null}
          {paletteOpen ? <Palette onClose={() => setPaletteOpen(false)} refresh={rescan} settings={showSettings} theme={toggleTheme} language={toggleLanguage} /> : null}
          {helpOpen ? <ShortcutHelp onClose={() => setHelpOpen(false)} /> : null}
          {settingsOpen ? <Settings style={style} providers={providers} hidden={hidden}
            autoScan={payload?.autoScan} autoScanBusy={autoScanBusy} autoScanError={autoScanError}
            onStyle={chooseStyle} onToggle={toggleProvider} onAutoScan={updateAutoScan} onClose={() => setSettingsOpen(false)} /> : null}
        </main>
      </div>
      </StyleColorsContext.Provider>
    </DashContext.Provider>
  );
}
