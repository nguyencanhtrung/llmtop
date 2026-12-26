# llmtop

A local dashboard and CLI that reads the AI coding agent transcripts on this machine (Claude Code, Codex and Antigravity CLI) and shows usage and cost. Node 22.18+ or 24+ (`node:sqlite` with FTS5; not 23), zero runtime dependencies: dashboard assets are bundled at build time.

## Commands

`make` lists the targets, `node bin/llmtop.mjs <command>` runs the CLI from the checkout ([docs/command.md](docs/command.md)).

Run `make test` and `make check` after every change; `make build` when the dashboard changed. `make demo` serves made-up data at http://localhost:4311, for anything you need to look at.

## Layout

Most files are named after what they hold. What the names do not tell:

| Path | Holds |
| --- | --- |
| `src/providers/` | One module per transcript source; `index.mjs` lists them |
| `src/archive.mjs`, `src/scan.mjs` | Append-only copy of the transcripts in `data/archive/<provider>/`, then ingest; extra folders (config `roots`) go to `data/archive/roots/<hash of the path>/<provider>/` |
| `src/machines.mjs` | Registered machines: ssh runs their scan, rsync mirrors their archive into `data/remotes/<name>/`; `mirrorArchiveRoot` (`src/mirror-path.mjs`) finds the current copy, `status.json` holds the last sync |
| `src/db.mjs`, `src/derive.mjs` | Schema of `data/usage.db`, and the values computed per session after ingest |
| `src/quota.mjs`, `src/rebuilds.mjs` | Plan quota and the `llmtop statusline` command; prompt cache rebuilds per request (not rebuilds of the database) |
| `src/dashboard.mjs`, `src/api.mjs`, `src/serve.mjs` | Rows for the page, the JSON API, the local server |
| `dashboard/` | Vite + React + TypeScript; views in `dashboard/src/views/`, by style (`classic/`, `console/`, `donut/`) with some shared between styles: check all three after a change; strings in `dashboard/src/i18n.tsx` (English and Vietnamese); `dashboard/src/extra.ts` and `dashboard/src/index.ts` let another app embed it |
| `test/fixtures/` | Builders of synthetic transcripts, the demo data, `parity.mjs` for scan changes |
| `scripts/upgrade-check.mjs` | CI check that data built by `llmtop@latest` reads the same after an upgrade |

The config is `~/.config/llmtop/config.json`; a checkout's `llmtop.config.json` is read only when that file does not exist. `src/config.mjs` holds the defaults; data goes to `data/` beside the config by default.

## Constraints

Each line is the short form. Read [Rules for the code](CONTRIBUTING.md#rules-for-the-code) before changing what a line is about, and [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing tests and before changing or reviewing scan, provider, derive, database, background or project identity code.

- **Network:** the server binds `127.0.0.1`; every outbound connection is one the user explicitly started.
- **API:** every `/api/*` request passes the Host check, every `POST` also the `x-llmtop: 1` and same-origin check, before anything runs.
- **Claude Code's `settings.json`** is the one file edited outside llmtop's own folders: only `statusLine`, only with consent, restored on uninstall.
- **Archive:** append-only, line numbers stable. Older layouts stay readable; a layout change bumps `ARCHIVE_VERSION`.
- **Mirrors** under `remotes/` are read-only for the scanner.
- **Database:** a schema change bumps `SCHEMA_VERSION`, which rebuilds it from the archive.
- **Providers:** parsing of a transcript format stays in its `src/providers/<name>.mjs`.
- **Totals:** `usage` and the dashboard report the same for the same window and filters; change both together.
- **Tests and examples** use synthetic data only. Never read `~/.claude`, never commit `data/`, real transcripts, project names or absolute home paths.
- **READMEs:** `README.md` and `README_VI.md` change together, describe the current state and stay short: one bullet per feature or limit, the detail in a guide under `docs/` linked from it.

## Git

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for Issues, branches, commits and pull requests. No AI or tool attribution in commits or pull requests.

<!-- llmyard:start -->
Run `llmyard resume --path .` at session start, after context compaction, and after creating or switching a branch or worktree (if missing, run `git status` and `git log -5` and report that `llmyard` is unavailable). Obey its `## Must` lines, read the full `rule_files` before tasks they govern, and update its `handoff` file after the plan is agreed, after each commit, after each user correction, and before risky or long steps. This repository's own instructions take precedence.
<!-- llmyard:end -->
