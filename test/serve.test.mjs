import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { serve } from "../src/serve.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

// What the page sends with every POST; the server refuses one without it.
const POST = { method: "POST", headers: { "x-llmtop": "1" } };
const output = (rows) => rows.facts.reduce((n, f) => n + f[8], 0);

// A built app stands in for dashboard/dist: its page, brand assets and one bundle.
function fakeDist() {
  const dist = mkdtempSync(join(tmpdir(), "llmtop-dist-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  writeFileSync(join(dist, "favicon.ico"), "ico");
  writeFileSync(join(dist, "favicon.svg"), "<svg/>");
  writeFileSync(join(dist, "apple-touch-icon.png"), "png");
  writeFileSync(join(dist, "site.webmanifest"), "{}");
  writeFileSync(join(dist, "assets", "app.js"), "export {};");
  return dist;
}

test("progress answers while a first scan is still reading", async () => {
  const home = makeHome();
  for (let k = 1; k <= 60; k++) writeTranscript(home.transcripts, "demo", sid(k), Array.from({ length: 40 }, (_, i) => assistant(`2026-11-01T01:00:${String(i).padStart(2, "0")}Z`, `m${k}-${i}`, { output_tokens: 10 })));
  const server = await serve(loadConfig(home.config), { port: 0, dist: fakeDist() });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    let over = false;
    const scan = fetch(`${url}/api/scan`, POST).then((r) => r.json()).then(() => { over = true; });
    const seen = [];
    while (!over) {
      const p = await fetch(`${url}/api/scan/progress`).then((r) => r.json());
      if (p && !over) seen.push(p.step);
    }
    await scan;
    assert.ok(seen.includes("read"), `saw ${seen.join(", ") || "nothing"} before the scan ended`);
  } finally {
    server.close();
  }
});

test("serve answers the API, scanning only on request, and serves the app for every page path", async () => {
  const home = makeHome();
  const s = sid(90);
  writeTranscript(home.transcripts, "demo", s, [user("2026-11-01T01:00:00Z", "start"), assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 100 })]);
  const scans = [];
  const server = await serve(loadConfig(home.config), { port: 0, dist: fakeDist(), onScan: (t) => scans.push(t.records) });
  const url = `http://127.0.0.1:${server.address().port}`;
  const data = () => fetch(`${url}/api/data`).then(async (r) => ({ status: r.status, body: await r.json() }));
  const scan = () => fetch(`${url}/api/scan`, POST).then((r) => r.json());
  try {
    // Before the first scan there is no database, and the API says so.
    const before = await data();
    assert.equal(before.status, 500);
    assert.match(before.body.error, /no database yet/);

    assert.deepEqual(await scan(), { files: 1, sessions: 1, records: 2, errors: [] });
    assert.equal(output((await data()).body), 100);

    // A line the host wrote since shows only after the next scan.
    writeTranscript(home.transcripts, "demo", s, [assistant("2026-11-01T01:01:00Z", "m2", { output_tokens: 50 })], { append: true });
    assert.equal(output((await data()).body), 100);
    assert.equal((await scan()).records, 1);
    assert.equal(output((await data()).body), 150);

    // Progress answers at once, and is null while no scan runs.
    assert.equal(await fetch(`${url}/api/scan/progress`).then((r) => r.json()), null);

    // Two scans at once both answer; they run one after the other.
    await Promise.all([scan(), scan()]);
    assert.deepEqual(scans, [2, 1, 0, 0]);

    // A POST without the page's header, as another web site could send it, is refused before anything runs.
    const foreign = await fetch(`${url}/api/scan`, { method: "POST" });
    assert.equal(foreign.status, 403);
    assert.match((await foreign.json()).error, /POST/);
    assert.equal(scans.length, 4);

    for (const path of ["/", "/sessions", "/effort?range=7"]) {
      const r = await fetch(url + path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get("content-type"), /text\/html/);
      assert.match(await r.text(), /<title>app<\/title>/);
    }
    const js = await fetch(`${url}/assets/app.js`);
    assert.match(js.headers.get("content-type"), /javascript/);
    await js.text();
    for (const [asset, mime] of [["/favicon.ico", /image\/x-icon/], ["/favicon.svg", /image\/svg\+xml/], ["/apple-touch-icon.png", /image\/png/], ["/site.webmanifest", /application\/manifest\+json/]]) {
      const r = await fetch(url + asset);
      assert.equal(r.status, 200, asset);
      assert.match(r.headers.get("content-type"), mime, asset);
      await r.arrayBuffer();
    }
    for (const [path, init, status] of [["/assets/gone.js", {}, 404], ["/api/nope", {}, 404], ["/api/data", POST, 404], ["/api/scan", {}, 404]]) {
      const r = await fetch(url + path, init);
      assert.equal(r.status, status, `${init.method ?? "GET"} ${path}`);
      await r.text();
    }

    await assert.rejects(serve(loadConfig(home.config), { port: server.address().port }), /port \d+ is in use/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("serve rejects a port that is not a number", () => {
  const r = makeHome().run("serve", "--port", "abc");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--port needs a port number, got abc/);
});

test("the port comes from the config file, 4310 when it is absent", () => {
  assert.equal(loadConfig(makeHome().config).port, 4310);
  assert.equal(loadConfig(makeHome({ port: 5000 }).config).port, 5000);
});

test("extra routes run through the same queue as the built-in ones", async () => {
  const home = makeHome();
  writeTranscript(home.transcripts, "demo", sid(91), [user("2026-11-01T01:00:00Z", "start"), assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 10 })]);
  const order = [];
  const routes = {
    "GET /api/extra": async () => { order.push("extra start"); await new Promise((r) => setTimeout(r, 50)); order.push("extra end"); return { ok: true }; },
    "GET /api/data": () => "overridden?",
  };
  const server = await serve(loadConfig(home.config), { port: 0, dist: fakeDist(), routes, onScan: () => order.push("scan") });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const [extra, scan] = await Promise.all([fetch(`${url}/api/extra`).then((r) => r.json()), fetch(`${url}/api/scan`, POST).then((r) => r.json())]);
    assert.deepEqual(extra, { ok: true });
    assert.equal(scan.records, 2);
    assert.deepEqual(order, ["extra start", "extra end", "scan"]);
    const data = await fetch(`${url}/api/data`).then((r) => r.json());
    assert.ok(Array.isArray(data.facts));
    assert.equal((await fetch(`${url}/api/extra`, POST)).status, 404);
    // An extra POST route is guarded like the built-in one.
    let ran = false;
    const guarded = await serve(loadConfig(home.config), { port: 0, dist: fakeDist(), routes: { "POST /api/extra": () => { ran = true; return {}; } } });
    try {
      const at = `http://127.0.0.1:${guarded.address().port}/api/extra`;
      assert.equal((await fetch(at, { method: "POST" })).status, 403);
      assert.equal(ran, false);
      assert.equal((await fetch(at, POST)).status, 200);
      assert.equal(ran, true);
    } finally {
      guarded.closeAllConnections();
      guarded.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("serve returns 400 for malformed URLs without crashing", async () => {
  const home = makeHome();
  const server = await serve(loadConfig(home.config), { port: 0, dist: fakeDist() });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const rawGet = (path) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
  try {
    for (const badPath of ["/%E0%A4%A", "/%ZZ", "//[invalid"]) {
      const res = await rawGet(badPath);
      assert.equal(res.status, 400, badPath);
      assert.equal(res.body, "bad request\n", badPath);
    }
    const ok = await fetch(`${url}/`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /<title>app<\/title>/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
