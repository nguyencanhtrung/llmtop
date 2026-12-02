import assert from "node:assert/strict";
import { test } from "node:test";
import { getJson } from "./api.ts";

test("getJson announces a server version that differs from the first one seen, and ignores a missing header", async () => {
  const events: string[] = [];
  Object.assign(globalThis, { dispatchEvent: (e: Event) => { events.push(e.type); return true; } });
  const answer = (version?: string) => {
    globalThis.fetch = async () => new Response("{}", { headers: version ? { "x-llmtop-version": version } : {} });
    return getJson("/api/data");
  };
  await answer();
  await answer("1.0.0");
  await answer("1.0.0");
  await answer();
  assert.deepEqual(events, []);
  await answer("1.0.1");
  assert.deepEqual(events, ["llmtop:version"]);
});
