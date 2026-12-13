# Quota

[README](../README.md) · [Known limitations](known-limitations.md)

The **Quota** tab shows how much of each plan's rate-limit windows is used: percent, reset time, countdown and how far through the window you are. Windows come from the provider, so a plan with other windows (or one window) shows exactly those.

| Provider | Source | Updates |
| --- | --- | --- |
| Claude | The statusline JSON Claude Code pipes to `llmtop statusline` (`rate_limits.five_hour`, `rate_limits.seven_day`) | While a Claude session is active |
| Codex | The newest `rate_limits` event (by its own timestamp) among the latest 20 rollouts, plus plan and credits | While a Codex session is active |
| agy | `agy --print "/usage" --output-format json`, run when you press **Refresh** | Only on click |

No provider is contacted in the background; while the tab is open the page re-reads the local files every 10 seconds. The numbers are what each provider sent with its own responses, so they stand still while no session runs; the page shows when each was updated and marks one older than 10 minutes as stale.

## Claude setup

Claude Code allows one `statusLine` command. In `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline" } }
```

To keep a statusline you already use, pass it with `--then`: llmtop saves the limits, then runs that command on the same input and prints its output unchanged, and keeps doing so if saving fails.

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline --then 'bash /path/to/your-statusline.sh'" } }
```

A plugin's script usually lives in a folder named after its version (`…/plugins/cache/<name>/<name>/4.7.0/…`), which changes when the plugin updates. To follow the newest one, let the shell pick it:

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline --then 'bash \"$(ls -d /path/to/plugins/cache/<name>/<name>/*/hooks/<script>.sh | sort -V | tail -1)\"'" } }
```

llmtop never edits `settings.json` itself.

`llmtop statusline` stores the latest snapshot in `<data>/quota/claude.json`. Several sessions share it: per window, the reading with the later reset wins, and within one window the higher used percent wins, so a slow session cannot replace a newer figure. The price: after switching account, or if the provider lowers a limit, the old figures stay until their window resets, because a stale reading cannot be told from a real decrease; delete `<data>/quota/claude.json` to clear them at once. Without `--then` it prints a short line such as `5h 31% · 7d 13%`. Limits appear for Claude.ai Pro, Max and Ultra plans after the first response of a session.

## agy

**Refresh** runs the official `agy` CLI once. This is the only place the page starts a command that reaches a provider, and only when you click. In a test run it reported no token use. A failed run shows its error and keeps the last figures. Check Google's current Antigravity terms before relying on it: they restrict reusing Antigravity credentials in third-party software, and llmtop never reads agy's credentials.

## Limits

- Codex: the newest event is looked for in the latest 20 rollouts, reading back from each file's end until its limit windows turn up, at most 16 MiB. Older data in a larger file is not seen.
- Claude: windows that a reading omits keep their last values until they reset; a window past its reset shows as reset.

## Not available

- Claude's per-model weekly bar (for example Fable): the statusline does not carry it.
- Codex's list of available usage-limit resets: not in the rollouts.
- Counts of past resets.
