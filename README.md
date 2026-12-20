<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Local usage and cost analytics for Claude Code, Codex and Antigravity**

[Tiếng Việt](README_VI.md) · [Quickstart](#quickstart) · [Features](#features) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-22.18%2B%20%7C%2024%2B-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/package.json)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-blue)](#quickstart)
[![License](https://img.shields.io/badge/license-MIT-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Console overview with total and output tokens, cost, sessions, cache savings and daily activity" width="900">
</picture>

</div>

_Console overview with 30 days of synthetic data._

## Why llmtop?

- **Local by default.** Read existing transcripts with zero setup. No API keys, proxy, or telemetry. Other machines are read only if you register them.
- **Multiple servers, one dashboard.** Combine usage from your machines over SSH on demand. [Guide](docs/multiple-servers.md).
- **Cache efficiency.** Estimate what prompt caching saves and compare the cost of different context compaction thresholds.
- **Web and CLI.** Explore charts in the browser or pipe `--json` into scripts and status lines.

## Quickstart

Requires **Node.js 22.18+ or 24+** (Node 23 lacks the SQLite FTS5 module).

```bash
npm install -g llmtop
llmtop start
```

On a fresh machine without Node.js/npm, run the guided installer (checks dependencies, asks before installing user-local Node.js, and installs `llmtop@latest`) or `make install` from a checkout:

```bash
curl -fsSL https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/scripts/install.sh | bash
```

Open <http://localhost:4310>. Use `llmtop stop` to stop the server or `npx llmtop serve` to try it without installing.

## How it works

llmtop scans `~/.claude/projects`, `~/.codex/sessions`, and `~/.gemini/antigravity-cli` by default, on Linux and macOS. It follows `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when set. Claude Code, Codex, and Antigravity need no changes.
It copies new records into a local append-only archive and indexes them in SQLite. The dashboard and CLI query the same local data. Set `providers.<key>.transcripts` (`claude`, `codex`, `agy`) in the config to read another folder, or `roots` to read [several folders per tool](docs/several-folders.md); see the [example config](llmtop.config.example.json).

## Dashboard

- **Startup.** A fresh profile uses Console and English. Console shows a scan log and Donut shows a progress ring while loading. Switch styles in **Settings**. The browser remembers style, theme, language, and visible providers.
- **Tokens.** Overview shows output tokens / total tokens. The comparison with the previous period uses output tokens.
- **Filters.** The default range is 14 days. Filter by provider, project, model, or effort. On mobile, use **Filters**. Links retain the current view and filters.
- **Sessions.** Open matching sessions from charts, project rows, and model rows. Select a title for details.
- **Shortcuts.** Use **⌘K** or **Ctrl+K** for commands, **1–8** for tabs, **/** for search, and **?** or **F1** for help.

## Features

- **Usage and cost.** Track tokens, spending, cache savings, and speed across providers.
- **Session retrospectives.** Use `llmtop digest` to recover pre-compaction owner messages and search across sessions. [Command guide](docs/command.md#session-digest).
- **Multiple servers.** Sync over SSH/rsync, filter by machine, and check sync status. [Setup](docs/multiple-servers.md).
- **Project trends.** Compare daily output and cost by project or model.
- **Repository identity.** Keep repositories with the same folder name separate by Git remote identity across checkouts and machines, recover identity for deleted `git worktree` sessions via local path ledger, worktree pointers, and push/PR metadata, and group mirrors or renames with `projectAliases`. [Details](docs/multiple-servers.md#counting).
- **Opt-in local auto-scan.** Disabled by default; optionally enable a local-only background scan interval during `llmtop start` setup or in Dashboard Settings to capture short-lived worktrees without touching SSH machine sync.
- **Plan quota.** The Quota tab shows the rate-limit windows of Claude, Codex and agy: used %, reset time and freshness. Claude and Codex read local files; agy runs its own `/usage` only when you press Refresh. `llmtop start` and `llmtop update` offer once, with the exact change shown, to point Claude Code's `statusLine` at llmtop (backed up, your own command kept working, a "no" remembered, restored by `llmtop uninstall`). [Setup](docs/quota.md).
- **Session details.** Inspect session totals, effort, and delegated work.
- **Context analysis.** Compare cache rebuilds, see median compaction wait when logs include timing, and test compaction thresholds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/context-dark.png">
  <img src="docs/assets/context-light.png" alt="Estimated context costs at different compaction thresholds" width="760">
</picture>

_Context costs by compaction threshold._

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/models-dark.png">
  <img src="docs/assets/models-light.png" alt="Main thread and subagent output by model" width="760">
</picture>

_Main thread and subagent output by model._

<details>
<summary><strong>View all Light &amp; Dark screenshots</strong></summary>

| Light | Dark |
| --- | --- |
| [Overview](docs/assets/overview-light.png) | [Overview](docs/assets/overview-dark.png) |
| [Subagents](docs/assets/models-light.png) | [Subagents](docs/assets/models-dark.png) |
| [Project cost share](docs/assets/treemap-light.png) | [Project cost share](docs/assets/treemap-dark.png) |
| [Activity](docs/assets/cache-light.png) | [Activity](docs/assets/cache-dark.png) |
| [Context](docs/assets/context-light.png) | [Context](docs/assets/context-dark.png) |
| [Sessions](docs/assets/sessions-light.png) | [Sessions](docs/assets/sessions-dark.png) |

</details>

<details>
<summary><strong>Top projects in Console and Donut</strong></summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/top-projects-console-dark.png">
    <img src="docs/assets/top-projects-console-light.png" alt="Top projects in Console" width="455">
  </picture>
  <br><sub>Console</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/top-projects-donut-dark.png">
    <img src="docs/assets/top-projects-donut-light.png" alt="Top projects in Donut" width="455">
  </picture>
  <br><sub>Donut</sub>
</p>

</details>

## CLI

Use `llmtop usage --by provider --json` to query usage by provider. The default window is 14 days. From a source checkout, use `node bin/llmtop.mjs` in place of `llmtop`.

See the [command reference](docs/command.md) for agent queries, token accounting, machine sync, and installation management.

## Known limitations

- [Concurrent scans](docs/known-limitations.md#concurrent-scans): All writers must be upgraded for scan locking.
- [Consistency](docs/known-limitations.md#consistency): A pull is not a snapshot of the source.
- [Invalid source files](docs/known-limitations.md#invalid-source-files): Damaged files or lines over 64 MiB block publication.
- [Disk and transfer cost](docs/known-limitations.md#disk-and-transfer-cost): Content checks and retained mirrors use disk and I/O.
- [Exit code](docs/known-limitations.md#exit-code): Remote failures alone do not produce a nonzero scan exit code.
- [Time limit](docs/known-limitations.md#time-limit): Each SSH or rsync call has a 30-minute limit.
- [Node on the server](docs/known-limitations.md#node-on-the-server): Node must be installed and discoverable on the server.
- [Update on the server](docs/known-limitations.md#update-on-the-server): Scans do not update remote llmtop installations.
- [Quota sources](docs/known-limitations.md#quota-sources): Claude's per-model weekly bar and Codex's available resets have no local source.
- [Windows](docs/known-limitations.md#windows): Windows is not supported.

## Configuration

The optional config is `~/.config/llmtop/config.json`. Override paths with `XDG_CONFIG_HOME`, `LLMTOP_CONFIG`, or `LLMTOP_DATA`. Changing `timeZone` rebuckets existing usage data automatically on the next scan without deleting the database ([details](docs/command.md#query-usage-from-an-agent-or-script)).

| Documentation | Contents |
| --- | --- |
| [Example config](llmtop.config.example.json) | Data sources and server options |
| [Reverse proxy](#reverse-proxy) | The `allowedHosts` key |
| [Multiple servers](docs/multiple-servers.md) | The `machines` key |
| [Pricing](prices.md) | Token rates by model |
| [Contributing](CONTRIBUTING.md) | Development workflow |
| [Brand assets](docs/brand/README.md) | Logos and icons |

### Reverse proxy

The server binds `127.0.0.1` and refuses an `/api/*` request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]`, and a POST whose `Origin` differs from its `Host`. This protects against DNS rebinding and cross-site posts. To reach the dashboard through a reverse proxy or a tunnel, list the host names it serves in `allowedHosts`:

```json
{ "allowedHosts": ["llmtop.example.com"] }
```

Each entry is an exact host name, without scheme, port, path or wildcard; the default is none. A listed host passes the `Host` check, and a POST whose `Origin` names a listed host passes when the proxy rewrites the `Host`. The `x-llmtop` header and same-site checks still apply.

llmtop has no login, so the proxy must authenticate every request before it reaches llmtop. Restart llmtop after changing the config.

## Development

```bash
git clone https://github.com/nguyencanhtrung/llmtop.git
cd llmtop
make demo         # Synthetic dashboard at http://localhost:4311
make test
make check
make build
make screenshots  # Refresh README screenshots with Chrome
```

## Acknowledgments

llmtop is based on [claudart-insights](https://github.com/vankhaivn/claudart-insights).
Thanks for creating the original project, [vankhaivn](https://github.com/vankhaivn)!

## License

[MIT](LICENSE).
