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

<sub>Console overview with 30 days of synthetic data.</sub>

</div>

## Quickstart

Requires **Node.js 22.15+**.

```bash
npm install -g llmtop
llmtop start
```

Open <http://localhost:4310>. Use `llmtop stop` to stop the server or `npx llmtop serve` to try it without installing.

llmtop reads local transcripts, stores an append-only archive, and indexes usage in SQLite. The dashboard listens on loopback and sends no telemetry.

## Dashboard

- **Startup.** A fresh profile uses Console and English. Console shows a scan log and Donut shows a progress ring while loading. Switch styles in **Settings**. The browser remembers style, theme, language, and visible providers.
- **Filters.** The default range is 14 days. Filter by provider, project, model, or effort. On mobile, use **Filters**. Links retain the current view and filters.
- **Sessions.** Open matching sessions from charts, project rows, and model rows. Select a title for details.
- **Shortcuts.** Use **⌘K** or **Ctrl+K** for commands, **1–7** for tabs, **/** for search, and **?** or **F1** for help.

## Views

| View | Includes |
| --- | --- |
| Overview & Projects | Cost, output, cache savings, speed, trends, and project cost share |
| Models & Subagents | Request behavior, effort, and delegated work |
| Activity | Working hours, tools, skills, and cache rebuilds |
| Context & Sessions | Compaction replay, context costs, and session details |

<details>
<summary><strong>Console screenshots</strong></summary>

| View | Light | Dark |
| --- | --- | --- |
| Overview | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/overview-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/overview-dark.png) |
| Subagents | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/models-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/models-dark.png) |
| Project cost share | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/treemap-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/treemap-dark.png) |
| Activity | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/cache-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/cache-dark.png) |
| Context | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/context-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/context-dark.png) |
| Sessions | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/sessions-light.png) | [Image](https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/sessions-dark.png) |

</details>

<details>
<summary><strong>Top projects in Console and Donut</strong></summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/top-projects-console-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/top-projects-console-light.png" alt="Top projects in Console" width="455">
  </picture>
  <br><sub>Console</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/top-projects-donut-dark.png">
    <img src="https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/docs/assets/top-projects-donut-light.png" alt="Top projects in Donut" width="455">
  </picture>
  <br><sub>Donut</sub>
</p>

</details>

## CLI

The CLI and dashboard give the same totals for the same date range and filters. Listing commands support `--json`.

```bash
llmtop serve                       # Run the dashboard in the foreground
llmtop scan                        # Archive and index new transcript lines
llmtop usage --days 14 --by model  # Summarize usage by model
llmtop prices                      # Check model pricing
llmtop show <session>:<line>        # Print an archived record
llmtop --help
```

## Update & Uninstall

```bash
llmtop update --check
llmtop update
llmtop uninstall --dry-run
llmtop uninstall
```

Updates contact npm only when requested. Uninstall keeps the config, archive, and database unless you pass `--purge`. Original provider transcripts are preserved.

## Configuration

The optional config is `~/.config/llmtop/config.json`. Override paths with `XDG_CONFIG_HOME`, `LLMTOP_CONFIG`, or `LLMTOP_DATA`.

| Documentation | Contents |
| --- | --- |
| [Example config](llmtop.config.example.json) | Data sources and server options |
| [Pricing](prices.md) | Token rates by model |
| [Contributing](CONTRIBUTING.md) | Development workflow |
| [Brand assets](docs/brand/README.md) | Logos and icons |

## Development

```bash
git clone https://github.com/nguyencanhtrung/llmtop.git
cd llmtop
make demo         # Synthetic dashboard at http://localhost:4311
make test
make check
make build
make screenshots  # Refresh the Console gallery with Chrome
```

## License

[MIT](LICENSE).
