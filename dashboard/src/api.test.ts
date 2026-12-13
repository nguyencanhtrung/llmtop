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

test("getJson turns a non-2xx answer into an ApiError that carries status, message and the body's code", async () => {
  const fail = (status: number, body: string) => {
    globalThis.fetch = async () => new Response(body, { status });
    return getJson("/api/quota/agy", { method: "POST" }).then(() => assert.fail("resolved"), (e) => e);
  };
  const coded = await fail(502, JSON.stringify({ error: "agy /usage failed", code: "agy-failed" }));
  assert.equal(coded.status, 502);
  assert.equal(coded.code, "agy-failed");
  assert.equal(coded.message, "502 agy /usage failed");
  const plain = await fail(500, JSON.stringify({ error: "boom" }));
  assert.equal(plain.code, undefined);
  assert.equal(plain.message, "500 boom");
  assert.equal((await fail(503, "not json")).message, "503");
});
