# Known limitations

[README](../README.md) · [Multiple servers](multiple-servers.md)

<a id="concurrent-scans"></a>

## Concurrent scans

Current llmtop writers sharing a data directory take one lock before scanning or publishing a mirror. Upgrade every process that writes to that directory to get this protection. Existing duplicated lines remain in the archive.

<a id="consistency"></a>

## Consistency

A client publishes the complete validated transfer together. Files may reflect different points in time if the source was writing during the pull.

<a id="invalid-source-files"></a>

## Invalid source files

A damaged transcript archive or a line over 64 MiB after decompression blocks publication for that machine. Sync keeps showing its previous mirror. Check the file named in the sync error and restore a valid source copy before retrying. On the first pull after upgrading, a damaged transcript left only in the legacy receiver mirror is excluded from the new generation.

<a id="disk-and-transfer-cost"></a>

## Disk and transfer cost

Rsync reads both archives to check file contents. The receiver shares unchanged files between generations and keeps the legacy mirror directory for downgrade compatibility. Changed legacy files can take up extra space on the receiver.

<a id="exit-code"></a>

## Exit code

`llmtop scan` exits 0 when only a machine failed; read its error line or `llmtop machine list`.

<a id="time-limit"></a>

## Time limit

Each ssh or rsync call stops after 30 minutes. A stopped rsync can leave its ssh process running, and a background process started by a login profile on the server can make `machine add` wait that long.

<a id="node-on-the-server"></a>

## Node on the server

Node.js is not installed for you. A Node loaded only by an interactive shell (fnm, asdf or mise in `.bashrc`) may not be found; use `--command`. Removing the Node version whose path was stored breaks the sync until the machine is added again.

<a id="update-on-the-server"></a>

## Update on the server

Only `machine add` installs or updates llmtop there, never a scan. If npm there uses another prefix than the registered llmtop, the update can install a second copy; run `llmtop update` there yourself or use `--command`.

<a id="quota-sources"></a>

## Quota sources

Quota shows only what each provider exposes locally ([guide](quota.md)). Claude's per-model weekly bar (for example Fable) and Codex's available usage-limit resets have no local source. Claude and Codex numbers stand still while no session runs. agy updates only when you press Refresh; extra `providers.agy.roots` folders show no limits unless they set `quotaCommand`, which runs only on Refresh (restart llmtop after changing the config). Two commands for one account produce two equal cards.

<a id="windows"></a>

## Windows

Not supported ([#42](https://github.com/nguyencanhtrung/llmtop/issues/42)).
