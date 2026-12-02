# llmtop

A local dashboard and CLI that reads the AI coding agent transcripts on this machine (Claude Code, Codex and Antigravity CLI) and shows usage and cost. Node 22.18+ or 24+ (`node:sqlite` with FTS5; not 23), zero runtime dependencies (dashboard assets bundled at build time); SQLite through `node:sqlite`.

## Commands

| Command | What it does |
| --- | --- |
| `make` | List the targets |
| `make start` / `make stop` | Build and serve the dashboard at http://localhost:4310 in the background (`data/serve.pid`, `data/serve.log`) / stop it |
| `make dev` | Serve the dashboard with hot reload, in the foreground |
| `make demo` | Serve made-up data at http://localhost:4311 |
| `make screenshots` | Retake the README screenshots, light and dark, from the `make demo` data with headless Google Chrome (`CHROME` points at another binary) |
| `make scan`, `make usage DAYS=30 BY=model`, `make prices` | The CLI (`node bin/llmtop.mjs <command>`) |
| `make test`, `make check`, `make build` | Tests (`node --test`), dashboard type-check, dashboard build |

Run `make test` and `make check` after every change; `make build` when the dashboard changed.

## Layout

| Path | Holds |
| --- | --- |
| `bin/llmtop.mjs` | CLI entry: scan, show, usage, prices, serve, start, stop, update, uninstall |
| `src/config.mjs` | Optional config (`~/.config/llmtop/config.json` by default, or `./llmtop.config.json` if present locally) and defaults (`~/.config/llmtop/data/`); unknown keys pass through |
| `src/process.mjs`, `src/install.mjs`, `src/update.mjs`, `src/uninstall.mjs` | Server runtime state (`serve.json`, `serve.log`), background `start`/`stop`, install-mode detection, explicit npmjs `update`, and `uninstall` |
| `src/providers/` | One module per transcript source (`claude.mjs`, `codex.mjs`, `agy.mjs`); `index.mjs` lists them |
| `src/archive.mjs`, `src/scan.mjs` | Append-only copy of each provider's transcripts under `data/archive/<provider>/`, then ingest |
| `src/db.mjs` | Schema of `data/usage.db`; bump `SCHEMA_VERSION` on any change and the database is rebuilt from the archive |
| `src/derive.mjs`, `src/usage.mjs`, `src/prices.mjs`, `src/effort.mjs`, `src/rebuilds.mjs`, `src/context.mjs` | Per-session values, usage rows and groupings, cost from `prices.md`, cache rebuilds per request, compactions and the context replay |
| `src/dashboard.mjs`, `src/api.mjs`, `src/serve.mjs` | Rows for the page, the JSON API (`/api/data`, `/api/scan`), the local server |
| `dashboard/` | Vite + React + TypeScript app; one file per view in `dashboard/src/views/`, strings in `i18n.tsx` (English and Vietnamese) |
| `dashboard/src/extra.ts`, `dashboard/src/index.ts` | How another app embeds the dashboard with views of its own |
| `test/` | `node --test` suites; `test/fixtures/` builds synthetic transcripts in temp folders, `demo.mjs` the `make demo` data |
| `scripts/upgrade-check.mjs` | CI upgrade check: data built by `llmtop@latest` from the demo transcripts, then scanned by the checkout, must give the same `usage --json` as a fresh build |
| `docs/brand/` | llmtop brand kit (`brand.json`, `README.md`, SVGs, PNGs, favicon) |
| `docs/assets/` | README screenshots, light and dark, taken by `make screenshots` |

## Constraints

- Nothing leaves the machine: the server binds `127.0.0.1`, and no code makes background network requests (`llmtop update` contacts npmjs only when explicitly run).
- The archive is append-only and keeps line numbers stable; never rewrite or delete archived lines.
- A change to the archive layout must keep reading older archives and bump `ARCHIVE_VERSION` in `src/archive.mjs` (stored in `archive/VERSION`); scan refuses an archive newer than the code.
- Provider-specific parsing stays in `src/providers/<name>.mjs`; a new provider is a new module plus its entry in `index.mjs` and the config docs.
- Tests and examples use synthetic data only. Never read `~/.claude`, never commit `data/`, real transcripts, project names or absolute home paths.
- `usage` and the dashboard must report the same totals for the same window and filters; a change to one changes both.
- Keep README.md and README_VI.md in step and written as current state.

## Git

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for Issues, branches, commits and pull requests. No AI or tool attribution in commits or pull requests.

<!-- studio-hub:start -->
## Studio hub: llmtop

If `HUB.md` exists in this repository root, read and follow it before project work; otherwise continue with this repository's own instructions.
Keep this repository's applicable instructions above shared hub defaults.
<!-- studio-hub:end -->
