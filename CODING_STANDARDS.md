# Coding Standards

Invariants that tests and type-checks cannot catch on their own. For workflow, commit format, and repository rules, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Incremental, rebuild, and copy-order parity

A scan that appends new lines must leave the same database and `usage --json` output as a rebuild from the archive alone, and copies of one session must give the same result in any read order.

- **Reviewer checks:** any change to `src/scan.mjs`, `src/derive.mjs`, `src/providers/`, or `src/db.mjs` uses `assertRebuildParity` (and `assertCopyOrderParity` when copies can arrive in more than one order) from `test/fixtures/parity.mjs`. Derived values depend on data alone (`COPY_ORDER`), never on scan arrival order or rowid order.

## SQLite lock safety

On POSIX systems, opening and closing a database file outside SQLite inside a process that already holds it drops every POSIX lock that process holds on the file, allowing another process to checkpoint or remove the WAL out from under it (see `warmCache` in `src/derive.mjs`).

- **Reviewer checks:** no code in a process that holds a `DatabaseSync` handle opens or closes that same database path with `node:fs`. Pre-reads, copies, or probes of an open database run in a child process or only after the handle is closed.

## Bounded logs from background work

Background work such as `autoScan` runs repeatedly without user interaction. Writing the same failure to `serve.log` on every tick fills the disk and hides earlier events.

- **Reviewer checks:** repeated failures in `autoScan` or any other timer deduplicate by error signature (as `lastAutoScanErrorSig` in `src/api.mjs` does) and log only when the error changes or clears. Unbounded per-tick logging is rejected.

## Credentials and host aliases in project identity

Remote URLs and git configs can embed tokens, passwords, usernames, or SSH host aliases that do not match the canonical remote repository identity.

- **Reviewer checks:** code that extracts or normalizes project identity from git remotes or repo metadata strips userinfo/credentials and resolves or ignores SSH host aliases without writing secrets to the database, logs, or API responses. Tests cover URLs with credentials and aliased hosts.

## Tests that can fail

A test that only checks a happy path, compares a few hand-picked columns, or runs against hand-made objects can pass even when the code breaks.

- **Reviewer checks:** new tests prove they fail when the guarded behavior is broken (for example, mutating real scan output for helper tests, or asserting the exact failure case for a bug fix). Assertions cover all relevant tables and fields, and tests do not swallow errors or skip when their fixture fails to set up.
