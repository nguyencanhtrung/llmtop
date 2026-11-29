# Architecture changes

## Dashboard navigation and session details

**Problem**. On the synthetic demo at 390 CSS px, Vietnamese tab labels overlapped in Console and Donut. The Projects tab kept a selected project in the filter bar while comparing the full project list. A command-palette result used the session title as a search query, which could match several sessions.

**Design**. The seven views share URL-backed filters. Links to matching sessions carry their source filters and use a separate event filter for cache rebuild, compaction, and subagent activity. Selecting a session adds its full key to the current URL and opens a detail dialog over the existing view. The API keeps the abbreviated display ID and adds the key. Detail figures cover the entire session and are labeled separately from the date-scoped figures in the list.

**Trade-offs**. Keeping the source view mounted preserves local pagination and scroll when the dialog closes. The dialog reuses indexed usage data, so the feature does not need a transcript endpoint. Projects intentionally retains the comparison across projects and identifies the active project.

**Tracking**. [Dashboard usability issue #13](https://github.com/nguyencanhtrung/llmtop/issues/13).

**Tags**. Design, navigation. User-facing behavior is documented in the English and Vietnamese READMEs.
