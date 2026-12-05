import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const LOCK_TIMEOUT = 25 * 60 * 1000; // less than the SSH command timeout
const RETRY_DELAY = 50;

// The lock file lives outside the archive and stays in place. SQLite releases the
// write lock when this connection closes or the process dies.
export async function withLock(path, run, { timeout = LOCK_TIMEOUT } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 0 });
  const deadline = performance.now() + timeout;
  try {
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        const code = err.errcode & 0xff;
        if (code !== 5 && code !== 6) throw err;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`timed out waiting for llmtop lock (${path})`, { cause: err });
        // Waiting in SQLite would block the event loop, including work that might hold this lock.
        await sleep(Math.min(RETRY_DELAY, remaining));
      }
    }
    return await run();
  } finally {
    db.close();
  }
}
