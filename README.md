<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Local usage and cost analytics for Claude Code, Codex and Antigravity**

[Tiếng Việt](README_VI.md) · [Quickstart](#quickstart) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.15-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/package.json)
[![License](https://img.shields.io/badge/license-MIT-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/overview-dark.png">
  <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/overview-light.png" alt="Console overview with output tokens, cost, sessions, cache savings and daily activity" width="900">
</picture>

<sub>Console, the default dashboard style, showing 14 days of synthetic Claude Code, Codex and Antigravity activity.</sub>

</div>

## Quickstart

```bash
npm install -g llmtop
llmtop start        # Run in background (survives closing the terminal); llmtop stop to end
```

Or run in the foreground with `llmtop serve`, or without installing via `npx llmtop serve`. Open <http://localhost:4310>.

- **Local-only:** Binds `127.0.0.1` only; zero telemetry, zero background network requests (only `llmtop update` contacts npmjs when invoked), zero runtime npm dependencies.
- **Zero setup:** Automatically reads `~/.claude/projects`, `~/.codex/sessions`, and `~/.gemini/antigravity-cli`, skipping absent tools.
- **Persistent archive:** Copies transcripts into append-only `.jsonl.zst` frames and indexes them into SQLite (`node:sqlite`) under `~/.config/llmtop/data/`. Requires **Node.js 22.15+**.

## Dashboard

The dashboard opens in **Console** and English on a fresh browser profile. While data loads, Console shows a startup log and Donut shows a progress ring. The startup screen uses your saved style, theme and language. Switch to **Donut** or **Classic** in Settings. All three styles show the same figures for a given date range and filters. Console uses striped meters, Donut uses rings and solid bars, and Classic keeps the sidebar layout. Change language (VI/EN) and theme in the header. The browser remembers these settings, including which providers you show.

The default range is **14 days**. Use the date picker for today, 7, 14 or 30 days, all time, or a custom range. Filter by provider, project, model and effort. On mobile, open Filters to edit your selection and apply it. A link keeps the current view and filters.

To try the dashboard from a checkout with generated data, run `make demo` and open <http://localhost:4311>.

Press **⌘K** or **Ctrl+K** to find sessions, apply filters such as `model:opus`, or run a command. On desktop, press **1–7** to switch tabs, **/** to search, and **?** or **F1** for shortcut help.

From Overview, open the sessions for a day or the ranked sessions for the selected metric. Projects and Models have links to their matching sessions. Activity, Context and Subagents link to sessions with the corresponding activity when available. Select a session title or a command-palette result to open that session’s details. Use Back to return to the same list or chart.

## Views

- **Overview & Projects:** Cost, output tokens, cache savings, speed, daily splits (model / provider / project / effort), and a Git-aware project treemap. Console and Donut also show daily output trends by project.
- **Models & Subagents:** Request behavior, effort comparisons, and main-thread vs. delegated subagent work across providers.
- **Activity & Cache:** Working hours heatmap, tool calls, skill sources, and prompt cache rebuilds by cause (`start`, `compaction`, `idle`, `other`).
- **Context & Sessions:** Pre/post-compaction context cost, counterfactual compaction replay, and sortable bilingual (EN/VI) session explorer.

<details>
<summary><strong>Console screenshots (light &amp; dark)</strong></summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/models-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/models-light.png" alt="Main thread and subagent output by model" width="880">
  </picture>
  <br><sub>Main thread and subagent breakdown across providers.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/treemap-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/treemap-light.png" alt="Repository cost share treemap" width="880">
  </picture>
  <br><sub>Project cost share. Each rectangle is sized by its share of the selected range’s total cost.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/cache-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/cache-light.png" alt="Prompt cache rebuilds by cause and extra cost" width="880">
  </picture>
  <br><sub>Prompt cache rebuilds by cause and extra cost.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/context-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/context-light.png" alt="Counterfactual compaction threshold replay" width="880">
  </picture>
  <br><sub>Compaction threshold replay.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/sessions-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/sessions-light.png" alt="Sortable sessions explorer" width="880">
  </picture>
  <br><sub>Sortable session explorer.</sub>
</p>

</details>

## CLI

CLI and dashboard totals stay identical for the same window and filters (`--json` supported on listing commands).

```bash
llmtop start [--port n]                   # Start dashboard in background (log ~/.config/llmtop/data/serve.log)
llmtop serve [--port n] [--daemon]        # Dashboard at http://localhost:4310 (--daemon detaches like start)
llmtop stop                               # Stop the running dashboard server
llmtop scan                               # Archive new transcript lines into usage.db
llmtop usage [--days n | --since d --until d] [--by day|model|provider|effort|project|session|hour|tool|skill|subagent]
             [--provider name] [--project name] [--model family] [--effort level] [--json]
llmtop prices [--json]                    # Verify prices.md against host cost records
llmtop show <session>:<line>              # Print one archived record
llmtop update [--check] [--json] [--force] # Check npmjs or upgrade to the latest release
llmtop uninstall [--purge] [--dry-run] [--yes]
                                          # Stop llmtop and remove the global installation
llmtop --help | --version
```

## Update & Uninstall

```bash
llmtop update --check          # Check npmjs for a newer release (supports --json)
llmtop update                  # Upgrade the global installation to the latest release
llmtop stop                    # Stop a running llmtop serve process
llmtop uninstall --dry-run     # Preview what uninstall will stop, remove, or keep
llmtop uninstall               # Stop llmtop and remove the global package (keeps ~/.config/llmtop)
llmtop uninstall --purge       # Also remove ~/.config/llmtop (config, archive, and usage.db)
```

- **`llmtop start`** (or `llmtop serve --daemon`) detaches the dashboard from the terminal and writes logs to `~/.config/llmtop/data/serve.log` (using `systemd-run --user` on systemd Linux so closing the terminal will not stop it). Run `llmtop stop` to end it.
- **`llmtop update`** queries `registry.npmjs.org` only when invoked (never in the background), detects your global package manager (`npm`, `pnpm`, `yarn`, or `bun`), automatically stops a running background daemon (`llmtop start` / `--daemon`) before upgrading and restarts it on the new version, and warns if a foreground `llmtop serve` is running so you can restart it afterward. From a local Git checkout or `npx`, it prints manual steps unless `--force` is passed.
- **`llmtop uninstall`** stops running `llmtop serve` processes, removes the global package, and asks for confirmation in interactive terminals (pass `--yes` or `-y` in scripts). By default it keeps `~/.config/llmtop`; add `--purge` to delete local config, archive, and SQLite data. Original provider transcripts (`~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli`) are never touched.

## Configuration

Optional settings live in `~/.config/llmtop/config.json` (see [llmtop.config.example.json](https://github.com/nguyencanhtrung/llmtop/blob/main/llmtop.config.example.json)). Override paths with `XDG_CONFIG_HOME`, `LLMTOP_CONFIG`, or `LLMTOP_DATA`. Token rates come from [prices.md](https://github.com/nguyencanhtrung/llmtop/blob/main/prices.md).

## Development

```bash
git clone https://github.com/nguyencanhtrung/llmtop.git && cd llmtop
make start        # Build dashboard and serve at http://localhost:4310 (make stop to end)
make demo         # Serve 10 weeks of synthetic data at http://localhost:4311
make test         # Run node --test suite (make check / make build / make screenshots)
```

See [CONTRIBUTING.md](https://github.com/nguyencanhtrung/llmtop/blob/main/CONTRIBUTING.md) and [docs/brand/README.md](https://github.com/nguyencanhtrung/llmtop/blob/main/docs/brand/README.md). [MIT License](https://github.com/nguyencanhtrung/llmtop/blob/main/LICENSE).
