<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Local usage and cost analytics for Claude Code, Codex and Antigravity**

[Tiếng Việt](README_VI.md) · [Quickstart](#quickstart) · [Features](#features) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-22.18%2B%20%7C%2024%2B-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/package.json)
[![License](https://img.shields.io/badge/license-MIT-blue)](https://github.com/nguyencanhtrung/llmtop/blob/main/LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Console overview with total and output tokens, cost, sessions, cache savings and daily activity" width="900">
</picture>

</div>

_Console overview with 30 days of synthetic data._

## Why llmtop?

- **Local by default.** Read existing transcripts with zero setup. No API keys, proxy, or telemetry. Other machines are read only if you register them.
- **Cache efficiency.** Estimate what prompt caching saves and compare the cost of different context compaction thresholds.
- **Web and CLI.** Explore charts in the browser or pipe `--json` into scripts and status lines.

## Quickstart

Requires **Node.js 22.18+ or 24+** (Node 23 lacks the SQLite FTS5 module).

```bash
npm install -g llmtop
llmtop start
```

Open <http://localhost:4310>. Use `llmtop stop` to stop the server or `npx llmtop serve` to try it without installing.

## How it works

llmtop scans `~/.claude/projects`, `~/.codex/sessions`, and `~/.gemini/antigravity-cli` by default, on Linux and macOS. It follows `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when set. Claude Code, Codex, and Antigravity need no changes.
It copies new records into a local append-only archive and indexes them in SQLite. The dashboard and CLI query the same local data. Set `providers.<key>.transcripts` (`claude`, `codex`, `agy`) in the config to read another folder; see the [example config](llmtop.config.example.json).

## Dashboard

- **Startup.** A fresh profile uses Console and English. Console shows a scan log and Donut shows a progress ring while loading. Switch styles in **Settings**. The browser remembers style, theme, language, and visible providers.
- **Tokens.** Overview shows output tokens / total tokens. The comparison with the previous period uses output tokens.
- **Filters.** The default range is 14 days. Filter by provider, project, model, or effort. On mobile, use **Filters**. Links retain the current view and filters.
- **Sessions.** Open matching sessions from charts, project rows, and model rows. Select a title for details.
- **Shortcuts.** Use **⌘K** or **Ctrl+K** for commands, **1–7** for tabs, **/** for search, and **?** or **F1** for help.

## Features

- **Usage and cost.** Track tokens, spending, cache savings, and speed across providers.
- **Project trends.** Compare daily output and cost by project or model.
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

## Multiple machines

llmtop can count the usage of your other machines, such as a remote development box, together with this one. It reads them over ssh, only when you ask for a scan.

See the [machine commands](docs/command.md#operations) for registration, sync, and removal.

- **Setup.** `machine add` writes the machine to the config, then checks it with `llmtop --version` over ssh. In a terminal, it lets ssh ask you to accept a new host key, and when no key works it runs `ssh-copy-id`, which asks for the password once and authorizes your public key there. llmtop never sees the password. With or without a terminal, it looks for llmtop in that machine's login shell and nvm folders, and if it is missing installs `llmtop@latest` with that machine's npm (under `~/.local` when the global folder is not writable; never with sudo) and stores its full path as `command`. Node.js must already be there. An older llmtop there is brought to the latest release (looked up on npmjs) by its own `llmtop update`; if this machine is the older one, the command reminds you to run `llmtop update` here. With `--command`, nothing is installed or updated there. If the check still fails, it prints the reason and a hint, and the machine stays registered. A name uses lowercase letters, digits, `.`, `_` and `-`; `local` is reserved for this machine.
- **Scan.** `llmtop scan` and the dashboard's **Refresh** button do three things per machine: run `llmtop scan` there over ssh, copy its archive here with `rsync`, then count the copy in the local scan. After the first sync, `rsync` transfers only what changed. Each peer is registered directly. If A reads from B and B reads from C, add C on A to include C there. Opening the dashboard scans this machine only, and nothing runs on a timer. `LLMTOP_NO_SYNC=1` keeps a scan on this machine.
- **Requirements.** An ssh key, without passphrase or loaded in `ssh-agent` (`ssh-keygen` makes one). `rsync` on both machines. Node.js 22.18+ or 24+ and npm on the other machine. The host is an ssh alias or `user@host`; for a port or an IPv6 address, define an alias in `~/.ssh/config`.
- **Storage.** Each machine's mirror lives under `remotes/<name>/` in the data folder (`~/.config/llmtop/data/` by default). A pull stages and validates its copy before publication. A file deleted on the source stays in the mirror. `status.json` records sync status. `machine remove` deletes the copy, and the next scan rebuilds the database without that machine.
- **Privacy.** The copy holds the other machine's raw transcripts: prompts, tool output and file paths. Register only machines you own.
- **Failures.** A machine that is offline or fails is reported on its own line with the time of the data still shown. Its earlier copy stays and is still counted, and the other machines sync as usual. If only the scan on the other machine fails, llmtop still tries to publish a valid copy of its archive. A failed or invalid transfer keeps the previous mirror. The other machines continue syncing. Links in the other machine's archive are not copied.
- **Counting.** A request found on two machines is counted once. Projects with the same name on different machines are shown as one project; the name is the one resolved on the machine that ran the session.
- **Versions.** The machines can run different llmtop versions; only the archive format matters. A copy written in a newer archive format than this llmtop reads is left out of the scan and reported as that machine's error; the rest is still scanned.
- **Dashboard.** With machines registered, the dashboard filters by machine and shows each machine's last sync status.
### Known limitations

- **Same project name.** Different repositories with the same name are shown as one project ([#45](https://github.com/nguyencanhtrung/llmtop/issues/45)).
- **Concurrent scans.** Current llmtop writers sharing a data directory take one lock before scanning or publishing a mirror. Upgrade every process that writes to that directory to get this protection. Existing duplicated lines remain in the archive.
- **Consistency.** A client publishes the complete validated transfer together. Files may reflect different points in time if the source was writing during the pull.
- **Invalid source files.** A damaged transcript archive or a line over 64 MiB after decompression blocks publication for that machine. Sync keeps showing its previous mirror. Check the file named in the sync error and restore a valid source copy before retrying. On the first pull after upgrading, a damaged transcript left only in the legacy receiver mirror is excluded from the new generation.
- **Disk and transfer cost.** Rsync reads both archives to check file contents. The receiver shares unchanged files between generations and keeps the legacy mirror directory for downgrade compatibility. Changed legacy files can take up extra space on the receiver.
- **Exit code.** `llmtop scan` exits 0 when only a machine failed; read its error line or `llmtop machine list`.
- **Time limit.** Each ssh or rsync call stops after 30 minutes. A stopped rsync can leave its ssh process running, and a background process started by a login profile on the server can make `machine add` wait that long.
- **Node on the server.** Node.js is not installed for you. A Node loaded only by an interactive shell (fnm, asdf or mise in `.bashrc`) may not be found; use `--command`. Removing the Node version whose path was stored breaks the sync until the machine is added again.
- **Update on the server.** Only `machine add` installs or updates llmtop there, never a scan. If npm there uses another prefix than the registered llmtop, the update can install a second copy; run `llmtop update` there yourself or use `--command`.
- **Windows.** Not supported ([#42](https://github.com/nguyencanhtrung/llmtop/issues/42)).

`machine add` stores the entry under `machines` in the config. `--command` and `--archive` set the two optional keys:

```json
{
  "machines": {
    "devbox": { "host": "me@devbox.example", "command": "llmtop", "archive": ".config/llmtop/data/archive" }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | required | ssh alias or `user@host` |
| `command` | `llmtop` | How to start llmtop there, such as `/full/path/to/llmtop` or `/full/path/to/node /full/path/to/llmtop` |
| `archive` | `.config/llmtop/data/archive` | Its archive folder, relative to the remote home unless absolute; no spaces |

## Configuration

The optional config is `~/.config/llmtop/config.json`. Override paths with `XDG_CONFIG_HOME`, `LLMTOP_CONFIG`, or `LLMTOP_DATA`.

| Documentation | Contents |
| --- | --- |
| [Example config](llmtop.config.example.json) | Data sources and server options |
| [Reverse proxy](#reverse-proxy) | The `allowedHosts` key |
| [Multiple machines](#multiple-machines) | The `machines` key |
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
