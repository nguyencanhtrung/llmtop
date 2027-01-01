# llmtop command reference

Run `llmtop` after installing the package. From the repository root, replace `llmtop` with `node bin/llmtop.mjs`. Use Node.js 22.18+ or 24+.

## Query usage from an agent or script

Use the CLI with `--json` to query the local index without starting the dashboard. Parse stdout and check the exit status and stderr separately.

```bash
llmtop usage --days 14 --by provider --json
llmtop usage --since 2026-01-01 --until 2026-01-31 --provider claude --by day --json
llmtop usage --days 7 --machine local --by session --json
llmtop usage --days 30 --by skill --json
llmtop sessions --cwd /path/to/repo --limit 5 --tail --json
llmtop prices --json
llmtop machine list --json
```

- `usage` defaults to 14 days ending today and groups by day and model. Date boundaries are inclusive in the configured timezone. Supply `--until YYYY-MM-DD` alone to start at the earliest indexed usage date. Supply `--since YYYY-MM-DD` alone to end today. Changing `timeZone` in `config.json` does not require deleting `usage.db`: on the next scan, llmtop detects that `timeZone` differs from the stored `bucket_tz` metadata (or that `bucket_tz` is absent on an existing database, rebucketing it once), recomputes `day` and `hour` from each request's stored `ts` in one transaction, and re-derives session figures. The rebucket step itself reads only `usage.db` without re-reading or modifying archives or mirrors (so previously indexed rows from unavailable or rejected mirrors are also updated). Host-reported costs stay unchanged, while estimated costs (sessions without a host cost) are priced by local day and may be repriced to match a fresh index.
- `--by` accepts `day`, `hour`, `provider`, `machine`, `model`, `effort`, `project`, `session`, `tool`, `skill`, or `subagent`. Tool, skill, and subagent groups cover sessions with usage that matches the query.
- Filters can be combined. Use `--provider claude|codex|agy`, `--machine local`, a registered name or the label of an [extra folder](several-folders.md), `--project ID_OR_NAME`, `--model FAMILY`, and `--effort LEVEL`. `--project` accepts a stable project ID (from `--by project --json` `key`), a mapped raw ID in `projectAliases`, or a unique project name. Discover filter values with the corresponding unfiltered grouping.
- Usage JSON returns `from`, `to`, `total` and `groups[].rows`. For `--by project`, each row uses the stable project ID in `key` and its display name in `label`. The token fields are `i` (uncached input), `cr` (cache read), `cw` (cache write), `o` (output), `th` (reported thinking within output), and `tokens` (total). `q` is the request count and `c` is cost in USD. Read `unpriced` and `total.costGaps` when reporting costs.
- `show SESSION:LINE` and `show SESSION/AGENT:LINE` return one raw archived record. Use an unambiguous session ID prefix and a 1-based archived line number. Raw records can contain prompts, tool output, and paths.
- `sessions [--cwd PATH] [--limit N] [--tail] [--no-scan] [--json]` lists recent sessions ordered by `last_ts DESC` (default limit `10`). Unless `--no-scan` is passed, it runs a local-only scan first so freshly written transcripts are indexed without SSH sync. When `--cwd` is given, it canonicalizes the path and matches against the session's canonical `cwd`. When `--tail` is passed, each session includes `tail.last_user` (up to 500 chars) and `tail.last_assistant` (text-only, up to 800 chars, excluding tool calls and thinking).
- A session's title is its custom name, else the host's own title, both read from the longest copy when several folders or machines hold the session, else the first non-blank line the owner typed, the earliest in any copy. A Claude Code session with none of these that an SDK call started (`claude -p`) takes the custom name or host title of another copy, else the first non-blank line of its first such prompt. A prompt that is only one host block, such as `<system-reminder>…</system-reminder>`, cannot be told from the host's own and is skipped. Titles from a typed line or a prompt are cut at 80 UTF-16 code units. The dashboard marks a session titled from its prompt `SDK`, and the prompt does not count as an owner turn or owner message.
- `usage`, `sessions`, `prices` and `show` can rebuild an older index from local data and report the rebuild on stderr. If no index exists, initialize it with `LLMTOP_NO_SYNC=1 llmtop scan`.

When the dashboard is running, `GET /api/data` returns the dashboard dataset and machine sync status. `GET /api/scan/progress` reports scan progress. Use `llmtop usage --json` for filtered aggregate queries.

## Session digest

```sh
llmtop digest --cwd . --days 7 --json
llmtop digest --project git:example.org/team/work --since 2026-01-01 --search '"existing rule" keep'
```

- `--cwd PATH` uses the same canonical working-directory match as `sessions`. `--project ID` matches the exact indexed `project_id`.
- The inclusive window ends today in the configured timezone. `--days N` counts calendar days including today, with a default of 14. `--since YYYY-MM-DD` takes precedence when both are supplied, as in `usage`.
- By default, a session qualifies when it has a compaction in the window. Its owner messages come from before its last compaction and may predate the window. With `--search TEXT`, sessions qualify through matching owner messages in the window, including sessions with zero compactions. Search requires all terms, preserves quoted phrases, and treats punctuation and operator names as input to the FTS5 tokenizer.
- `compactions` counts all indexed compactions for the session, including subagents, as in `sessions`. `compaction_events` gives their timestamps, known triggers, and subagent flags. Each entry in `owner_messages` has a timestamp, the number of later main-conversation compactions, and a line usable with `llmtop show <session>:<line>`. A null line means the indexed record could not be located in the selected archive copy. Owner text is provided for review without correction labels or raw tool outputs.
- `--limit N` defaults to 10 newest sessions and is capped at 100. Each session shows up to 20 newest matching owner messages and 50 newest compaction events in chronological order. Each message and title is capped at 2,000 UTF-16 code units. The JSON provides totals and truncation flags at each applicable level. Without `--json`, the command prints Markdown with transcript text displayed literally. Owner messages and titles omit C0 and C1 controls except tab and line feed, and omit bidirectional formatting controls. Unicode joiners are preserved in both formats.
- The command scans local transcripts first, without SSH sync. `--no-scan` reads the existing index and archives, so it requires a current index.

## Compare token totals

For all indexed history through a specific date, provide the provider and cutoff without `--since`. This example uses `jq` to extract the date range and token breakdown.

```bash
llmtop usage --provider codex --until 2026-12-05 --by provider --json |
  jq '{from, to, total: (.total | {tokens, i, cr, cw, o, th, q, sessions})}'
```

`tokens = i + cr + cw + o`. Codex input already contains its cache categories, so llmtop splits them out before summing. Modern Codex logs use per-response usage, deduplicated by response ID. For older logs, llmtop derives increments from consecutive cumulative counters when available. Claude reports uncached input, cache reads and cache writes separately, and llmtop counts each response once using its cumulative usage. The thinking breakdown is included in output.

Compare the same provider, cutoff, timezone and machine coverage. Codex account activity includes cached input, uncached input and output. Its lifetime figure comes from the account service, whereas llmtop counts usage recorded in the archives it can read. Claude session summaries can cover usage that has no individual request in a transcript. llmtop's date, model and effort breakdowns count transcript requests. Overview shows **Output / total tokens** (`o` / `tokens`). The previous-period comparison and sparkline use output tokens. [Codex activity semantics](https://github.com/openai/codex/pull/25315) · [Claude cache accounting](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

## Operations

| Command | What it does |
| --- | --- |
| `llmtop --help` / `llmtop --version` | Print command help or the installed version |
| `llmtop scan` | Sync registered machines, append new transcript lines to the archive, and index usage. Prefix with `LLMTOP_NO_SYNC=1` to skip remote sync |
| `llmtop serve [--port N] [--daemon]` | Run the dashboard in the foreground, or in the background with `--daemon` |
| `llmtop start [--port N]` / `llmtop stop` | Start or stop the background dashboard. The default port is 4310 |
| `llmtop machine add NAME HOST [--command CMD] [--archive PATH]` | Register and verify a remote machine. With the default setup, it may install or update llmtop there |
| `llmtop machine list [--json]` | Read registered machines, their last sync status, and errors from the last scan of their copied archives |
| `llmtop machine remove NAME` | Remove a machine and delete its copied archive |
| `llmtop update --check [--json]` | Check npm for the latest release |
| `llmtop statusline [--then <command>]` | Claude Code statusLine command: stores the plan limits it receives on stdin for the Quota tab, then prints them or runs `<command>` on the same input ([guide](quota.md)) |
| `llmtop update [--force]` | Upgrade the global install and scan with the new version |
| `llmtop uninstall [--dry-run] [--purge] [--yes]` | Remove the global install. Use `--dry-run` to preview, or `--purge` to also remove llmtop's config and data |

Use `LLMTOP_CONFIG` to select a config file and `LLMTOP_DATA` to select a data directory. See the [example config](../llmtop.config.example.json) and [multi-machine setup](multiple-servers.md).

## Sync and recovery

Each machine serves its own archive. If A registers B and B registers C, A gets B’s usage. Register C directly on A to include C’s usage. A and B can both pull C while C keeps a single archive.

The local writer lock serializes scans, index rebuilds and mirror publication. If a process stops partway through appending a frame, the next scan discards the verified partial frame and reads those transcript lines again. It indexes a fully written frame left behind by an interrupted scan. [Concurrent scan and recovery tests](../test/concurrent-scan.test.mjs) · [Issue #46](https://github.com/nguyencanhtrung/llmtop/issues/46)

Pulls for the same registered machine run one at a time. Each pull stages and validates the received archive before publication. A failed transfer keeps the last published mirror available. SSH and rsync run outside the local writer lock, so local scans can proceed during a transfer. A successful mirror can contain files from different points in time if the source changes during the transfer. [Machine sync tests](../test/machines.test.mjs) · [Issue #53](https://github.com/nguyencanhtrung/llmtop/issues/53)

A damaged transcript archive or a line over 64 MiB after decompression blocks publication while that file is present on the source. `llmtop machine list --json` reports the sync error and last successful pull. During migration, llmtop keeps valid legacy history and skips damaged legacy transcripts that are absent from the source.

If one mirror delays reconciliation after migration, local usage and healthy mirrors continue to update. The scan reports which machine is waiting for its index to be reconciled.
