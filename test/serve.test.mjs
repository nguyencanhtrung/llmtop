import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApi } from "../src/api.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan } from "../src/scan.mjs";
import { serve } from "../src/serve.mjs";
import { assistant, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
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

test("allowedHosts lets a proxy's host and Origin through; look-alikes, foreign origins and cross-site posts stay refused", async () => {
  const home = makeHome();
  const server = await serve({ ...loadConfig(home.config), allowedHosts: ["llmtop.example.com"] }, { port: 0, dist: fakeDist() });
  const port = server.address().port;
  const send = (method, path, headers) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => { body += chunk; }).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
    });
    req.on("error", reject).end();
  });
  const page = { "x-llmtop": "1" };
  try {
    for (const host of ["llmtop.example.com", "LLMTOP.example.com:443"]) {
      const get = await send("GET", "/api/scan/progress", { host });
      assert.equal(get.status, 200, host);
      assert.equal(get.headers["x-llmtop-version"], JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
      const post = await send("POST", "/api/scan", { ...page, host, origin: `https://${host}`, "sec-fetch-site": "same-origin" });
      assert.equal(post.status, 200, host);
    }
    for (const host of ["example.com", "evil-llmtop.example.com", "llmtop.example.com.evil.net", "xllmtop.example.com"]) {
      const r = await send("GET", "/api/scan/progress", { host });
      assert.equal(r.status, 403, host);
      assert.match(r.body.error, /allowedHosts/);
      assert.ok(!r.body.error.includes(host), "the reason does not echo the Host");
    }
    // A proxy that rewrites Host to localhost: the Origin of the page is its allowed host.
    const rewritten = { ...page, host: `localhost:${port}`, "sec-fetch-site": "same-origin" };
    assert.equal((await send("POST", "/api/scan", { ...rewritten, origin: "https://llmtop.example.com" })).status, 200);
    assert.equal((await send("POST", "/api/scan", { ...rewritten, origin: "https://evil.example" })).status, 403);
    assert.equal((await send("POST", "/api/scan", { ...rewritten, origin: "https://llmtop.example.com.evil.net" })).status, 403);
    assert.equal((await send("POST", "/api/scan", { ...rewritten, origin: "https://llmtop.example.com", "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await send("POST", "/api/scan", { host: "llmtop.example.com", origin: "https://llmtop.example.com", "sec-fetch-site": "same-origin" })).status, 403, "no x-llmtop header");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("without allowedHosts only localhost is answered, and every API answer names the version", async () => {
  const home = makeHome();
  const server = await serve(loadConfig(home.config), { port: 0, dist: fakeDist() });
  const port = server.address().port;
  try {
    const own = await fetch(`http://127.0.0.1:${port}/api/scan/progress`);
    assert.equal(own.status, 200);
    assert.match(own.headers.get("x-llmtop-version"), /^\d+\.\d+\.\d+/);
    const other = await new Promise((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/api/scan/progress", headers: { host: "llmtop.example.com" } }, (res) => { res.resume(); resolve(res); }).on("error", reject).end();
    });
    assert.equal(other.statusCode, 403);
    assert.ok(other.headers["x-llmtop-version"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("GET /api/data caches rows across unchanged reads and rebuilds on external writes, alias changes, and prices changes", async () => {
  const home = makeHome();
  const s = sid(91);
  writeTranscript(home.transcripts, "demo", s, [user("2026-11-01T01:00:00Z", "start"), assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 100 })]);
  await scan(loadConfig(home.config));

  let builds = 0;
  const cfg = loadConfig(home.config);
  const api = createApi(cfg, {
    buildRows: (live, now) => {
      builds++;
      return buildUsageRows(live, now);
    },
  });
  const getData = async (expectedStatus = 200) => {
    let status = 0;
    let body = "";
    const res = {
      writeHead(code) { status = code; return this; },
      end(chunk) { body = chunk; },
    };
    await api({ method: "GET", url: "/api/data", headers: { host: "127.0.0.1" } }, res);
    assert.equal(status, expectedStatus);
    return JSON.parse(body);
  };

  try {
    const first = await getData();
    assert.equal(builds, 1);
    assert.equal(output(first), 100);

    // An empty -wal file must not invalidate the cache, and scanned stays live.
    writeFileSync(`${cfg.database}-wal`, "");
    await new Promise((r) => setTimeout(r, 5));
    const second = await getData();
    assert.equal(builds, 1);
    assert.notEqual(second.scanned, first.scanned);

    // Deleting the empty -wal also keeps the cache warm.
    rmSync(`${cfg.database}-wal`, { force: true });
    const third = await getData();
    assert.equal(builds, 1);
    assert.equal(output(third), 100);

    // A write by another connection/process invalidates and rebuilds.
    writeTranscript(home.transcripts, "demo", s, [assistant("2026-11-01T01:01:00Z", "m2", { output_tokens: 55 })], { append: true });
    await scan(loadConfig(home.config));
    const fourth = await getData();
    assert.equal(builds, 2);
    assert.equal(output(fourth), 155);

    // Changing projectAliases in config.json invalidates and rebuilds.
    const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
    rawCfg.projectAliases = { "git:gitlab.com/team/unused": "git:github.com/team/absent" };
    writeFileSync(home.config, JSON.stringify(rawCfg));
    const fifth = await getData();
    assert.equal(builds, 3);
    assert.deepEqual(fifth.projectAliases, { "git:gitlab.com/team/unused": "git:github.com/team/absent" });

    // An empty prices file is tracked (unlike empty WAL) and invalidates when created/removed.
    writeFileSync(cfg.prices, "");
    await getData();
    assert.equal(builds, 4);
    rmSync(cfg.prices);
    await getData();
    assert.equal(builds, 5);
  } finally {
    api.stop();
  }
});

test("GET /api/data invalidates when prices.md content changes with same inode, size, and mtime", async () => {
  const home = makeHome();
  const s = sid(92);
  writeTranscript(home.transcripts, "demo", s, [
    user("2026-11-01T01:00:00Z", "start"),
    assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 1000, input_tokens: 100 }),
    cost(1, { modelUsage: { "claude-opus-5-5": { costUSD: 0.0025 } } }),
  ]);
  const cfg = loadConfig(home.config);
  const table = (outPrice) => [
    "| model | from | input | output | cache read | cache write 5m | cache write 1h |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    `| claude-opus-5-5 | 2025-01-01 | 5 | ${outPrice} | 1 | 5 | 5 |`,
    "",
  ].join("\n");
  writeFileSync(cfg.prices, table(2));
  utimesSync(cfg.prices, 1700000000, 1700000000);
  await scan(loadConfig(home.config));

  const api = createApi(loadConfig(home.config));
  const getData = async () => {
    let status = 0;
    let body = "";
    const res = {
      writeHead(code) { status = code; return this; },
      end(chunk) { body = chunk; },
    };
    await api({ method: "GET", url: "/api/data", headers: { host: "127.0.0.1" } }, res);
    assert.equal(status, 200);
    return JSON.parse(body);
  };

  try {
    const before = await getData();
    const initialFresh = buildUsageRows(loadConfig(home.config));
    assert.deepEqual(before.facts[0][14], initialFresh.facts[0][14]);

    // Overwrite in place with same size and restored mtime.
    writeFileSync(cfg.prices, table(9));
    utimesSync(cfg.prices, 1700000000, 1700000000);

    const after = await getData();
    const fresh = buildUsageRows(loadConfig(home.config));
    assert.notDeepEqual(fresh.facts[0][14], before.facts[0][14]);
    assert.deepEqual(after.facts[0][14], fresh.facts[0][14]);
  } finally {
    api.stop();
  }
});
