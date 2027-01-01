# Several folders per tool

[Tiếng Việt](several-folders-vi.md)

llmtop reads one folder per tool: `providers.<key>.transcripts`, or the tool's default. When a tool keeps data in more folders on the same machine, such as several `CLAUDE_CONFIG_DIR` or `CODEX_HOME` profiles, or an agent in a container whose state folder is on the host, list the others in `providers.<key>.roots` in `~/.config/llmtop/config.json`:

```json
{
  "providers": {
    "claude": { "roots": [{ "path": "~/.claude-work/projects", "label": "work" }] },
    "codex": {},
    "agy": { "roots": [{ "path": "~/containers/agent-1/antigravity-cli", "label": "agent-1" }] }
  }
}
```

When `providers` is present, only the tools listed in it are read. Keep an entry, even an empty one, for each tool you use.

| Key | Default folder | A root's `path` points at |
| --- | --- | --- |
| `claude` | `~/.claude/projects` | a `projects` folder |
| `codex` | `~/.codex/sessions` | a `sessions` folder |
| `agy` | `~/.gemini/antigravity-cli` | an `antigravity-cli` folder |

- **Read-only.** Titles, project folders and subagent links are read from each folder too. llmtop writes nothing there.
- **Labels.** `label` is optional and becomes a value of the machine filter: `llmtop usage --machine work`, `--by machine`, and the Machine filter in the dashboard. Without a label, sessions count as this machine, `local`. Use lowercase letters, digits, `.`, `_` and `-`. A registered machine's name cannot be reused.
- **No double counting.** A session found in several folders counts once. It takes the label of the folder with the longest copy. When copies have the same length, an extra folder's label is used; if several labelled folders hold it, it takes one of their labels.
- **Missing folders.** A scan reports a folder that is missing or cannot be read, and scans everything else. If a folder inside it cannot be read, new data from that extra folder waits until it can.
- **Removed folders.** Data already archived from a folder you take off the list stays, and counts as `local`.
- **Changes.** Restart a running dashboard after editing the list.
- **Quota.** Plan limits for Claude and Codex are read from the first folder only. For agy, a root shows a limits card only when it sets `quotaCommand`, a list of strings that prints the JSON of `agy --print "/usage" --output-format json` (for example `["docker", "exec", "agent-1", "agy", "--print", "/usage", "--output-format", "json"]`); a root without it shows no limits. It runs only on **Refresh**. Two commands for the same account give two equal cards. Restart llmtop after changing the config; see [Quota](quota.md#agy).

Each extra folder has its own archive under `archive/roots/`. This is archive format 3. An llmtop from before this feature refuses it, so update llmtop on every machine that [reads this one](multiple-servers.md).
