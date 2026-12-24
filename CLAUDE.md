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
| `llmtop digest` | Summarize indexed session compactions and owner messages for retrospectives |
| `make test`, `make check`, `make build` | Tests (`node --test`), dashboard type-check, dashboard build |

Run `make test` and `make check` after every change; `make build` when the dashboard changed. See [CODING_STANDARDS.md](CODING_STANDARDS.md) for review invariants.

## Layout

| Path | Holds |
| --- | --- |
| `bin/llmtop.mjs` | CLI entry: scan, machine, show, sessions, digest, usage, prices, statusline, serve, start, stop, update, uninstall |
| `src/config.mjs` | Optional config (`~/.config/llmtop/config.json` by default, or `./llmtop.config.json` if present locally) and defaults (`~/.config/llmtop/data/`); unknown keys pass through |
| `src/process.mjs`, `src/install.mjs`, `src/update.mjs`, `src/uninstall.mjs` | Server runtime state (`serve.json`, `serve.log`), background `start`/`stop`, install-mode detection, explicit npmjs `update`, and `uninstall` |
| `src/providers/` | One module per transcript source (`claude.mjs`, `codex.mjs`, `agy.mjs`); `index.mjs` lists them |
| `src/archive.mjs`, `src/scan.mjs` | Append-only copy of each provider's transcripts under `data/archive/<provider>/`, then ingest; a provider's extra folders (config `roots`) go under `data/archive/roots/<key>/<provider>/`, `key` a hash of the folder's path |
| `src/machines.mjs` | The `machine add/list/remove` command and the sync of the config's `machines` (validated by `normalizeMachines` in `src/config.mjs`): per machine, `ssh <host> 'env LLMTOP_NO_SYNC=1 <command> scan'`, then `rsync -rt` of its archive (regular files only, no links); run by `llmtop scan` and `POST /api/scan?machines=1` only |
| `data/remotes/<name>/` | One registered machine: `archive/`, a mirror of its archive that scan ingests with the machine's name as `source`, and `status.json`, its last sync |
| `src/sessions-command.mjs`, `src/digest-command.mjs` | Recent sessions and bounded compaction digests with owner-message search |
| `src/db.mjs` | Schema of `data/usage.db`; bump `SCHEMA_VERSION` on any change and the database is rebuilt from the archive |
| `src/derive.mjs`, `src/usage.mjs`, `src/prices.mjs`, `src/effort.mjs`, `src/rebuilds.mjs`, `src/context.mjs` | Per-session values (`repo-ledger.json` for local deleted-worktree path recovery), usage rows and groupings, cost from `prices.md`, cache rebuilds per request, compactions and the context replay |
| `src/statusline-setup.mjs` | The one-time offer to point Claude Code's `statusLine` at `llmtop statusline` (`start` and an up-to-date `update` run it in-process; after an install `update` runs it through the new binary's hidden `llmtop setup-statusline`) and its restore on uninstall |
| `src/quota.mjs` | Plan quota: `llmtop statusline` (Claude Code statusLine input, `--then` chains another command), newest Codex `rate_limits`, agy `/usage` on click; snapshots in `data/quota/` |
| `src/dashboard.mjs`, `src/api.mjs`, `src/serve.mjs` | Rows for the page, the JSON API (`/api/data`, `/api/scan`, `/api/settings` for opt-in local-only `autoScan`, `/api/quota`), the local server |
| `dashboard/` | Vite + React + TypeScript app; one file per view in `dashboard/src/views/`, strings in `i18n.tsx` (English and Vietnamese) |
| `dashboard/src/extra.ts`, `dashboard/src/index.ts` | How another app embeds the dashboard with views of its own |
| `test/` | `node --test` suites; `test/fixtures/` builds synthetic transcripts in temp folders, `demo.mjs` the `make demo` data |
| `scripts/upgrade-check.mjs` | CI upgrade check: data built by `llmtop@latest` from the demo transcripts, then scanned by the checkout, must give the same `usage --json` as a fresh build |
| `docs/brand/` | llmtop brand kit (`brand.json`, `README.md`, SVGs, PNGs, favicon) |
| `docs/assets/` | README screenshots, light and dark, taken by `make screenshots` |

## Constraints

- The server binds `127.0.0.1`, and no code makes background network requests. The only outbound connections are `llmtop update` and `llmtop machine add` (npmjs) and the machine setup and sync (ssh and rsync, only to machines the user registered), each only when the user explicitly runs it: `llmtop update`, `llmtop machine add`, `llmtop scan`, or `POST /api/scan?machines=1` from the dashboard's Refresh. One more click-only command reaches a provider: the Quota tab's agy Refresh (`POST /api/quota/agy`) runs the official `agy --print /usage`; llmtop never reads agy's credentials. Claude and Codex quota come from local files only (`llmtop statusline`, Codex rollouts). The one file outside llmtop's own folders that llmtop edits is Claude Code's `settings.json` `statusLine` (`CLAUDE_CONFIG_DIR`, else `~/.claude`): only after a y/N in a terminal or the step's own `--statusline yes` (never a generic `--yes`), only that key, with the user's original object kept verbatim in the llmtop config, a private exclusive backup, a re-read before an atomic write, and an exact restore by `llmtop uninstall` only while the file still holds what llmtop wrote (`src/statusline-setup.mjs`); with no Claude config folder nothing is read or written. The sync only pulls; no local data is sent. Only `machine add` changes a server: in a terminal it may run `ssh-copy-id`, and without `--command` it may install or update llmtop with the server's package manager, never with sudo.
- Every `/api/*` request must name `localhost`, `127.0.0.1`, `[::1]` or a host in the config's `allowedHosts` (exact names, empty by default; for a reverse proxy, which must authenticate: llmtop has no login) as its Host, and every `POST /api/*` must carry `x-llmtop: 1` and be same-origin (its Origin is its Host, or an allowed host when a proxy rewrites the Host), or it is answered 403 before anything runs: a web page on another origin must never start a scan or a sync. The page's `getJson` (`dashboard/src/api.ts`) sends the header. Every `/api` answer carries `x-llmtop-version`; the page shows a reload notice when it changes.
- The mirrors under `remotes/` are read-only for the scanner: it never writes, rotates or deletes there. Only the sync writes them (rsync without `--delete`, plus `status.json`), and only `machine remove` deletes one.
- The archive is append-only and keeps line numbers stable; never rewrite or delete archived lines.
- A change to the archive layout must keep reading older archives and bump `ARCHIVE_VERSION` in `src/archive.mjs` (stored in `archive/VERSION`); scan refuses an archive newer than the code.
- Provider-specific parsing stays in `src/providers/<name>.mjs`; a new provider is a new module plus its entry in `index.mjs` and the config docs.
- Tests and examples use synthetic data only. Never read `~/.claude`, never commit `data/`, real transcripts, project names or absolute home paths.
- `usage` and the dashboard must report the same totals for the same window and filters; a change to one changes both.
- Keep README.md and README_VI.md in step and written as current state.

## README writing

- Keep `README.md` and `README_VI.md` concise: product value, key features, the shortest working quickstart, and links to further documentation.
- Summarize each feature or limitation in one short bullet. Put detailed setup, configuration, edge cases, and troubleshooting in a focused document under `docs/`, linked from the relevant README summary.
- When adding important topics, keep the main takeaway in both READMEs and create or update the detailed guide in `docs/`. Maintain links when moving content.

## Git

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for Issues, branches, commits and pull requests. No AI or tool attribution in commits or pull requests.

<!-- llmyard:start -->
Run `llmyard resume --path .` at session start, after context compaction, and after creating or switching a branch or worktree (if missing, run `git status` and `git log -5` and report that `llmyard` is unavailable). Obey its `## Must` lines, read the full `rule_files` before tasks they govern, and update its `handoff` file after the plan is agreed, after each commit, after each user correction, and before risky or long steps. This repository's own instructions take precedence.
<!-- llmyard:end -->
