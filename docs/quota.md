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

Claude Code allows one `statusLine` command, and llmtop offers to set it up for you.

### Automatic setup

The first `llmtop start` in a terminal, and the end of `llmtop update`, ask once whether to point Claude Code's `statusLine` at `llmtop statusline`. The question shows the exact change, for example `(none) -> llmtop statusline` or `<your command> -> llmtop statusline`, and the file it touches (`settings.json` in `CLAUDE_CONFIG_DIR`, else `~/.claude`). With no Claude config folder llmtop reads, asks and writes nothing.

- **Your command keeps working.** llmtop stores your original `statusLine` object unchanged in its own config (`claudeStatusLine`) and `llmtop statusline` runs it itself on the same input, printing its output byte for byte. `settings.json` holds only `llmtop statusline`; nothing of your command is rewritten, including plugin version folders.
- **Declining.** Answer `n` and llmtop remembers it and never asks again; an empty answer leaves it open for the next time. A `statusLine` that is not a `command` is left alone with a message, and a second run changes nothing.
- **No terminal.** Nothing changes without one unless you pass the step's own flag: `llmtop update --statusline yes` or `llmtop start --statusline yes` (`no` declines for good); both run the step even when llmtop is already up to date or a server is already running. `--yes` of those commands never applies it, and the hint printed without a terminal shows no command text.
- **Safe write.** llmtop writes a private backup first (`settings.json.llmtop-backup-<time>`, mode 0600, created exclusively next to the file), serializes concurrent runs with a lock, aborts if the file or any link on its path changed while the question was open, resolves symlinks to the canonical file (storing it, so uninstall refuses a retargeted link) and refuses a dangling one, keeps the file's mode and replaces it atomically.
- **Removal.** `llmtop uninstall` puts the original object back exactly, but only while `settings.json` still holds what llmtop wrote; otherwise it leaves the file alone and says why (and where the backup is). A `settings.json` that llmtop created is removed again. If the restore fails, `--purge` keeps the config that holds your original and the command exits 1. It restores before `--purge` deletes the config that holds the original.

### By hand

Without the offer, edit `~/.claude/settings.json`:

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


`llmtop statusline` stores the latest snapshot in `<data>/quota/claude.json`. Several sessions share it: per window, the reading with the later reset wins, and within one window the higher used percent wins, so a slow session cannot replace a newer figure. If the file stays busy for 200 ms, that reading is not saved; the snapshot catches up when a session sends it, or a newer one, again. The price: after switching account, or if the provider lowers a limit, the old figures stay until their window resets, because a stale reading cannot be told from a real decrease; delete `<data>/quota/claude.json` to clear them at once. Without `--then` and without a stored original it prints a short line such as `5h 31% · 7d 13%`; with either, it prints that command's output instead (`--then` wins when both exist). A chained command runs without an output size limit, a failure or a 5-second timeout is reported on stderr, and a chained command that runs `llmtop statusline` again is not run a second time. Limits appear for Claude.ai Pro, Max and Ultra plans after the first response of a session.

## agy

**Refresh** runs the official `agy` CLI once. This is the only place the page starts a command that reaches a provider, and only when you click. In a test run it reported no token use. A failed run shows its error and keeps the last figures. Check Google's current Antigravity terms before relying on it: they restrict reusing Antigravity credentials in third-party software, and llmtop never reads agy's credentials.

To show limits for extra agy folders (`providers.agy.roots`), add `quotaCommand` to each entry that has its own account:

```json
{
  "path": "~/containers/agent-1/antigravity-cli",
  "label": "agent-1",
  "quotaCommand": ["docker", "exec", "agent-1", "agy", "--print", "/usage", "--output-format", "json"]
}
```

- The value is a non-empty list of strings (the first item not blank), run directly without a shell, with the same 30-second timeout, 1 MiB output limit and closed stdin as the host command. No `~` or variable expansion is done.
- The program is looked up on the `PATH` of the llmtop server; a relative path resolves against the server's working folder (the data folder when `llmtop start` uses systemd, otherwise the folder llmtop was started in), not the config's folder as for `path`. Use an absolute path for a script.
- The command must print the same JSON as `agy --print "/usage" --output-format json`.
- It runs only when you press **Refresh** (opening the tab, its 10-second reload and background scans run none).
- Clicking **Refresh** on any agy card refreshes the host and every root with `quotaCommand` in parallel; each card has its own busy state, error and snapshot (`<data>/quota/agy-<root key>.json`). A failed card keeps its last figures.
- A root without `quotaCommand` shows no limits card.
- If two commands report the same account, the tab shows two equal cards; leave `quotaCommand` out of one of them.
- Restart llmtop after changing the config.

## Limits

- Codex: the newest event is looked for in the latest 20 rollouts, reading back from each file's end until its limit windows turn up, at most 16 MiB. Older data in a larger file is not seen.
- Claude: windows that a reading omits keep their last values until they reset; a window past its reset shows as reset.

## Not available

- Claude's per-model weekly bar (for example Fable): the statusline does not carry it.
- Codex's list of available usage-limit resets: not in the rollouts.
- Counts of past resets.
