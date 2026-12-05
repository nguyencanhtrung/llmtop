import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withLock } from "../src/lock.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-lock-"));
  const children = [];
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "data", "write.lock");
  const moduleUrl = new URL("../src/lock.mjs", import.meta.url).href;
  return {
    path,
    spawn(script) {
      const source = `import { withLock } from ${JSON.stringify(moduleUrl)}; const path = process.argv[1]; ${script}`;
      const child = spawn(process.execPath, ["--input-type=module", "--eval", source, path], {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const exited = once(child, "exit");
      children.push({ child, exited });
      return { child, exited };
    },
  };
}

test("lock waits for a different process and can acquire after the holder is killed", { timeout: 10_000 }, async (t) => {
  const home = fixture(t);
  const holder = home.spawn(`
    import { once } from "node:events";
    await withLock(path, async () => {
      process.send("held");
      await once(process, "message");
    });
  `);
  assert.equal((await once(holder.child, "message"))[0], "held");

  const contender = home.spawn(`
    import { setTimeout as sleep } from "node:timers/promises";
    const done = withLock(path, () => process.send("acquired"));
    await sleep(20);
    process.send("still running");
    await done;
  `);
  assert.equal((await once(contender.child, "message"))[0], "still running");
  const acquired = once(contender.child, "message");
  holder.child.kill("SIGKILL");
  assert.deepEqual(await holder.exited, [null, "SIGKILL"]);
  assert.equal((await acquired)[0], "acquired");
  assert.deepEqual(await contender.exited, [0, null]);
});

test("lock times out on contention and releases when its callback rejects", { timeout: 10_000 }, async (t) => {
  const { path } = fixture(t);
  await assert.rejects(withLock(path, async () => {
    await assert.rejects(withLock(path, () => assert.fail("entered while the lock was held"), { timeout: 40 }),
      /timed out waiting for llmtop lock/);
    throw new Error("callback failed");
  }), /callback failed/);
  assert.equal(await withLock(path, () => "released", { timeout: 0 }), "released");
});
