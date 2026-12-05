import { projectLabel } from "../vm/projectFilter.ts";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useDash } from "../dash.ts";
import type { Key } from "../i18n.tsx";
import { slice } from "../model.ts";
import { providerForModel } from "../vm/filterChoices.ts";
import { paletteFilters, searchable, suggestFilters } from "../vm/palette.ts";
import { sessionKey, sessionReference } from "../vm/sessionDetail.ts";
import { MobileSheet } from "./MobileSheet.tsx";
import "../styles/commands.css";

type Actions = {
  refresh: () => void;
  settings: () => void;
  theme: () => void;
  language: () => void;
};
type Result = { label: string; meta?: string; run: () => void };

export function Palette({ onClose, refresh, settings, theme, language }: Actions & { onClose: () => void }) {
  const { M, filter, t, f, set } = useDash();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const candidates = useMemo(() => paletteFilters(M), [M]);
  const sessions = useMemo(() => [...new Set(slice(M, filter).map(({ s }) => s))].map((s) => M.sessions[s]), [M, filter]);
  const search = searchable(query).trim();
  const filters = suggestFilters(candidates, query).map((proposal): Result => ({
    label: proposal.map(({ key, value }) => `${t(key)} · ${key === "project" ? projectLabel(M, value) : value}`).join("  +  "),
    run: () => {
      const patch = Object.fromEntries(proposal.map(({ key, value }) => [key, value]));
      if (patch.model && !patch.provider && M.providers.length > 1) {
        const provider = providerForModel(M, M.models.indexOf(patch.model));
        if (provider) patch.provider = provider;
      }
      set(patch);
    },
  }));
  const found = search ? sessions.filter((session) =>
    searchable([session.title, M.projects[session.p], sessionKey(session)].join(" ")).includes(search)).slice(0, 8).map((session): Result => ({
    label: session.title || t("untitled"),
    meta: [M.projects[session.p], M.providers[session.pr ?? 0], M.machines.length > 1 ? M.machines[session.mc ?? 0] : "", f.startText(session), sessionReference(sessions, session)].filter(Boolean).join(" · "),
    run: () => set({ session: sessionKey(session) }),
  })) : [];
  const commands: (Result & { terms: string })[] = [
    { label: t("kRescan"), terms: "refresh rescan r", run: refresh },
    { label: t("settings"), terms: "settings s", run: settings },
    { label: t("theme"), terms: "theme dark light t", run: theme },
    { label: t("toggleLanguage"), terms: "language en vi l", run: language },
  ].filter(({ label, terms }) => searchable(`${label} ${terms}`).includes(search));
  const groups = [[t("palFilters"), filters], [t("palSessions"), found], [t("palCommands"), commands]] as const;
  const results = groups.flatMap(([, rows]) => rows);
  const exactCommand = commands.findIndex(({ label, terms }) => search === searchable(label) || terms.split(" ").includes(search));
  const preferred = exactCommand >= 0 ? filters.length + found.length + exactCommand : 0;
  const active = Math.min(index ?? preferred, results.length - 1);
  const choose = ({ run }: Result) => { onClose(); run(); };
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (active >= 0) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [id, active]);

  let row = 0;
  return (
    <MobileSheet title={t("palette")} closeLabel={t("close")} onClose={onClose}>
      <div className="command-palette">
        <input ref={input} role="combobox" aria-label={t("palettePlaceholder")} placeholder={t("palettePlaceholder")} autoComplete="off"
          aria-expanded={results.length > 0} aria-controls={`${id}-list`} aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined} value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(null); }} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !results.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((active + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
            } else if (event.key === "Enter" && active >= 0) {
              event.preventDefault();
              choose(results[active]);
            }
          }} />
        <div id={`${id}-list`} role="listbox" aria-label={t("palette")} className="command-results">
          {groups.map(([title, rows]) => rows.length ? <div role="group" aria-label={title} key={title}>
            <h3 aria-hidden="true">{title}</h3>
            {rows.map((result) => {
              const number = row++;
              return <button type="button" key={number} id={`${id}-${number}`} role="option" tabIndex={-1} aria-selected={number === active}
                title={[result.label, result.meta].filter(Boolean).join(" · ")} onPointerMove={() => setIndex(number)} onClick={() => choose(result)}>
                {result.meta ? <><span>{result.label}</span><small className="command-session-meta">{result.meta}</small></> : result.label}
              </button>;
            })}
          </div> : null)}
        </div>
      </div>
    </MobileSheet>
  );
}

const KEYS = [
  ["? / F1", "kHelp"], ["/", "kSearch"], ["⌘/Ctrl K", "kCommands"], ["1–7", "kViews"],
  ["R", "kRescan"], ["S", "settings"], ["T", "theme"], ["L", "toggleLanguage"],
] as const satisfies readonly (readonly [string, Key])[];

export function ShortcutHint({ openHelp }: { openHelp: () => void }) {
  const { t } = useDash();
  return <footer className="command-hints">{KEYS.map(([key, label]) => (
    <span key={key}><kbd>{key}</kbd>{" "}{t(label)}</span>
  ))}<button type="button" className="shell-button" onClick={openHelp}>{t("shortcuts")}</button></footer>;
}

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const { t } = useDash();
  return <MobileSheet title={t("shortcuts")} closeLabel={t("close")} onClose={onClose}>
    <dl className="command-help">{[...KEYS, ["Tab / ← →", "filters"], ["↵ / ↓", "filters"], ["⌫", "reset"], ["Esc", "close"]].map(([key, label]) => (
      <div key={key}><dt><kbd>{key}</kbd></dt><dd>{t(label as Key)}</dd></div>
    ))}</dl>
  </MobileSheet>;
}
