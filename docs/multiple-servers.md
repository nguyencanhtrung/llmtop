# Multiple servers

llmtop can count the usage of your other machines, such as a remote development box, together with this one. It reads them over ssh, only when you ask for a scan.

See the [machine commands](command.md#operations) for registration, sync, and removal.

## Quick example

```bash
llmtop machine add devbox me@devbox.example
llmtop scan
llmtop machine list
```

## Setup

`machine add` writes the machine to the config, then checks it with `llmtop --version` over ssh. In a terminal, it lets ssh ask you to accept a new host key, and when no key works it runs `ssh-copy-id`, which asks for the password once and authorizes your public key there. llmtop never sees the password. With or without a terminal, it looks for llmtop in that machine's login shell and nvm folders, and if it is missing installs `llmtop@latest` with that machine's npm (under `~/.local` when the global folder is not writable; never with sudo) and stores its full path as `command`. Node.js must already be there. An older llmtop there is brought to the latest release (looked up on npmjs) by its own `llmtop update`; if this machine is the older one, the command reminds you to run `llmtop update` here. With `--command`, nothing is installed or updated there. If the check still fails, it prints the reason and a hint, and the machine stays registered. A name uses lowercase letters, digits, `.`, `_` and `-`; `local` is reserved for this machine.
## Scan

`llmtop scan` and the dashboard's **Refresh** button do three things per machine: run `llmtop scan` there over ssh, copy its archive here with `rsync`, then count the copy in the local scan. On **Refresh**, the dashboard scans locally and updates the page first, then syncs the registered machines and updates again. After the first sync, `rsync` transfers only what changed. Each peer is registered directly. If A reads from B and B reads from C, add C on A to include C there. Opening the dashboard scans this machine only, and nothing runs on a timer. `LLMTOP_NO_SYNC=1` keeps a scan on this machine.
## Requirements

An ssh key, without passphrase or loaded in `ssh-agent` (`ssh-keygen` makes one). `rsync` on both machines. Node.js 22.18+ or 24+ and npm on the other machine. The host is an ssh alias or `user@host`; for a port or an IPv6 address, define an alias in `~/.ssh/config`.
## Storage

Each machine's mirror lives under `remotes/<name>/` in the data folder (`~/.config/llmtop/data/` by default). A pull stages and validates its copy before publication. A file deleted on the source stays in the mirror. `status.json` records sync status, and `scan-errors.json` in the data folder records errors the last scan found in the mirrors (removed when there are none). `machine list` and the dashboard show both. `machine remove` deletes the copy and drops its stored scan error, and the next scan rebuilds the database without that machine.
## Privacy

The copy holds the other machine's raw transcripts: prompts, tool output and file paths. Register only machines you own.
## Failures

A machine that is offline or fails is reported on its own line with the time of the data still shown. Its earlier copy stays and is still counted, and the other machines sync as usual. If only the scan on the other machine fails, llmtop still tries to publish a valid copy of its archive. A failed or invalid transfer keeps the previous mirror. The other machines continue syncing. Links in the other machine's archive are not copied.
## Counting

A request found on two machines is counted once. Sessions with a proven Git remote identity (`git:<host>/<namespace>/<repo>`) group together across checkouts and machines, even when local folder names differ. Sessions without a proven identity stay scoped to their source machine and project name (`unknown:<machine>:<name>`).

## Project aliases

Use `projectAliases` in `config.json` to map exact raw project IDs (`git:<host>/<path>` or `unknown:<machine>:<name>`) to one canonical ID—for example to group a GitHub/GitLab mirror, a renamed repository path, or a no-remote folder:

```json
{
  "projectAliases": {
    "git:gitlab.example/team/app": "git:github.com/team/app",
    "unknown:devbox:app": "git:github.com/team/app"
  }
}
```

Mappings are one-level only: chains, cycles, self-mappings, wildcards, and credential-bearing IDs are rejected. Edits take effect at query time without rescanning transcripts; a running dashboard picks up `config.json` changes on reload or refresh without restarting the server, while archived raw identities and mirrors remain untouched. A merged group keeps the canonical ID's own display name when present (otherwise the alphabetically first alias name). Links or `--project` filters using a mapped raw ID resolve to its canonical ID; if that canonical target has no indexed usage, the CLI exits with an error and the dashboard reports an unknown project.

## Versions

The machines can run different llmtop versions; only the archive format matters. Upgrade the receiver first when the archive format version increases (format 2 adds `project-ids.json`). A copy written in a newer archive format than this llmtop reads is left out of the scan and reported as that machine's error; the rest is still scanned.

When `SCHEMA_VERSION` increases, the next scan or query performs a one-time rebuild of `usage.db` from the local archive and mirrors. After upgrading a source machine, a sync that brings only `project-ids.json` refreshes the receiver's project identities without requiring new transcript records.
## Dashboard

With machines registered, the dashboard filters by machine and shows each machine's last sync status and any error from the last scan.
## Machine configuration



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

See [known limitations](known-limitations.md) for operational caveats and troubleshooting.
