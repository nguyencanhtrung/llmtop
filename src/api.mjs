// The dashboard's JSON API, shared by `serve` and the Vite dev server (`npm run dev`).
//   GET  /api/data  the rows of the views, plus `machines`: each registered machine's last sync, read from disk, with
//                   what the last scan found wrong in its mirror
//   POST /api/scan  scans, then answers what it added; with ?machines=1 (an explicit refresh) it first syncs the
//                   registered machines over ssh. Without it nothing leaves this machine.
//   GET  /api/quota  plan limits per provider, read from local files; POST /api/quota/agy runs `agy --print /usage`
//                    (with ?account=<root key>, that root's quotaCommand; the one click-only exception to "nothing leaves"; see quota.mjs)
//   GET  /api/scan/progress  the running scan's or sync's progress (see scan in scan.mjs), or null; answered at once, outside the queue
// Other requests run one at a time, so a read never sees a scan half done and two scans never overlap. The sync of the
// machines runs before its scan enters that queue: reads are answered while a slow machine is still copying.
// A POST is answered only to the page itself (see foreign). Every answer carries x-llmtop-version, so a page left open
// across an upgrade can tell. Hosts other than localhost are answered only when the config's allowedHosts lists them.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { buildUsageRows } from "./dashboard.mjs";
import { normalizeAutoScan, reloadMachines, reloadProjectAliases, reloadTimeZone, saveAutoScan } from "./config.mjs";
import { machineStatus, syncMachines, VERSION, withScanErrors } from "./machines.mjs";
import { agyQuotaRoots, readQuota, refreshAgy } from "./quota.mjs";
import { scan, scanErrors } from "./scan.mjs";
import { zoner } from "./zone.mjs";

const JSON_TYPE = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-llmtop-version": VERSION };

// True for a POST another web site could have sent. A page elsewhere can make the browser POST here, but only as a
// "simple" request: x-llmtop is not allowed on one without a CORS preflight, which this server never approves (OPTIONS
// has no route and no access-control header). The browser's own account of the sender is checked as well.
// The Origin must be the Host, or an allowed host: a proxy may rewrite the Host.
function foreign(req, allowed) {
  if (req.headers["x-llmtop"] !== "1") return true;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return true;
  if (!req.headers.origin) return false;
  try {
    const origin = new URL(req.headers.origin);
    return origin.host !== req.headers.host && !allowed.includes(origin.hostname);
  } catch {
    return true;
  }
}

// The server listens on this machine only, so a request naming any other host reached it through a domain rebound to
// 127.0.0.1: to the browser that page is same-origin and may send any header. A host the user allows (a reverse proxy)
// is the exception.
function rebound(req, allowed) {
  try {
    return !["localhost", "127.0.0.1", "[::1]", ...allowed].includes(new URL(`http://${req.headers.host}`).hostname);
  } catch {
    return true;
  }
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function statKey(path, nonEmpty = false) {
  if (!path) return null;
  try {
    const s = statSync(path);
    return nonEmpty && !s.size ? null : [s.ino, s.size, s.mtimeMs];
  } catch {
    return null;
  }
}

function fileDigest(path) {
  if (!path) return null;
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

function dataKey(c, now) {
  return JSON.stringify([
    statKey(c.database),
    statKey(`${c.database}-wal`, true),
    fileDigest(c.prices),
    c.projectAliases,
    Object.keys(c.machines ?? {}),
    c.timeZone,
    zoner(c.timeZone)(now.toISOString()).day,
  ]);
}

// Returns a handler that answers /api/* and resolves true, or resolves false for any other path.
// onScan receives each scan's totals and the machines it synced. `extra` adds handlers, "METHOD /api/path": () => value, that run in the
// same queue; a built-in route wins over an extra one of the same name.
export function createApi(config, { onScan = () => {}, routes: extra = {}, buildRows = buildUsageRows } = {}) {
  const allowed = config.allowedHosts ?? [];
  let autoScan = normalizeAutoScan(config.autoScan);
  let timer = null;
  let scanPending = false;
  let lastAutoScanErrorSig = "";
  let queue = Promise.resolve();
  let progress = null;
  let syncProgress = null;
  let syncing = null;
  const agyRefreshes = new Map();
  let machineErrors = [];
  let cachedKey = null;
  let cachedRows = null;
  const rowsCache = {};
  const currentConfig = () => ({ ...config, machines: reloadMachines(config), timeZone: reloadTimeZone(config) });
  // One sync at a time: a refresh that arrives during one waits for it instead of starting ssh and rsync again.
  const sync = () => {
    syncing ??= syncMachines(currentConfig(), { onProgress: ({ done, total }) => { syncProgress = { reason: "update", step: "sync", done, total, bytes: 0, totalBytes: 0 }; } })
      .finally(() => { syncing = null; syncProgress = null; });
    return syncing;
  };
  const runLocalAutoScan = () => {
    if (scanPending || progress !== null) return;
    scanPending = true;
    const done = queue.then(async () => {
      try {
        const t = await scan(currentConfig(), { onProgress: (p) => { progress = p; } });
        machineErrors = t.machineErrors;
        const hasDataChanges = (t.files + t.records + t.copied + t.generations) > 0;
        const errors = scanErrors(t);
        const errSig = errors.length ? JSON.stringify({ errors }) : "";
        if (hasDataChanges) {
          onScan(t, []);
        } else if (errSig && errSig !== lastAutoScanErrorSig) {
          for (const e of errors) process.stderr.write(`llmtop auto-scan: ${e}\n`);
        }
        lastAutoScanErrorSig = errSig;
      } catch (err) {
        const msg = err?.message ?? String(err);
        const errSig = JSON.stringify({ error: msg });
        if (errSig !== lastAutoScanErrorSig) {
          lastAutoScanErrorSig = errSig;
          process.stderr.write(`llmtop auto-scan error: ${msg}\n`);
        }
      } finally {
        progress = null;
        scanPending = false;
      }
    });
    queue = done;
  };
  const reschedule = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (autoScan.enabled) {
      timer = setInterval(runLocalAutoScan, autoScan.intervalSec * 1000);
      timer.unref?.();
    }
  };
  reschedule();
  const routes = {
    ...extra,
    "GET /api/data": () => {
      const now = new Date();
      const live = { ...currentConfig(), projectAliases: reloadProjectAliases(config) };
      const key = dataKey(live, now);
      if (key !== cachedKey) {
        cachedRows = buildRows(live, now, rowsCache);
        cachedKey = key;
      }
      return { ...cachedRows, scanned: now.toISOString(), machines: withScanErrors(machineStatus(live), machineErrors), autoScan };
    },
    "GET /api/quota": () => readQuota(config),
    "POST /api/quota/agy": () => refreshAgy(config), // not reached through the queue, see agyRefreshes below
    "POST /api/settings": (_url, _machines, next) => {
      saveAutoScan(config, next);
      autoScan = next;
      config.autoScan = next;
      reschedule();
      return { autoScan };
    },
    "POST /api/scan": async (url, machines) => {
      try {
        const t = await scan(currentConfig(), { onProgress: (p) => { progress = p; } });
        machineErrors = t.machineErrors;
        onScan(t, withScanErrors(machines, machineErrors));
        return { files: t.files, sessions: t.sessions, records: t.records, errors: scanErrors(t) };
      } finally {
        progress = null;
      }
    },
  };
  const handler = (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return Promise.resolve(false);
    }
    const path = url.pathname;
    if (!path.startsWith("/api/")) return Promise.resolve(false);
    if (rebound(req, allowed)) {
      res.writeHead(403, JSON_TYPE).end(JSON.stringify({ error: "the llmtop API answers only on localhost and the hosts in allowedHosts; to reach it through another host, add that host to allowedHosts in the llmtop config and restart llmtop" }));
      return Promise.resolve(true);
    }
    if (req.method === "POST" && foreign(req, allowed)) {
      res.writeHead(403, JSON_TYPE).end(JSON.stringify({ error: "POST is answered only to the llmtop page" }));
      return Promise.resolve(true);
    }
    if (req.method === "POST" && path === "/api/quota/agy") {
      // Outside the queue, like the machine sync: a slow agy must not hold up reads.
      // One run at a time per account; different accounts may run in parallel.
      const account = url.searchParams.get("account");
      const refreshKey = account === null ? "" : account;
      if (account !== null && !agyQuotaRoots(config).some((r) => r.key === account)) {
        res.writeHead(404, JSON_TYPE).end(JSON.stringify({ error: "unknown agy account" }));
        return Promise.resolve(true);
      }
      let pending = agyRefreshes.get(refreshKey);
      if (!pending) {
        pending = refreshAgy(config, account === null ? undefined : { account }).finally(() => { agyRefreshes.delete(refreshKey); });
        agyRefreshes.set(refreshKey, pending);
      }
      return pending.then((p) => res.writeHead(200, JSON_TYPE).end(JSON.stringify(p)), (err) => {
        res.writeHead(err?.status ?? 500, JSON_TYPE).end(JSON.stringify({ error: err.message, ...(err.quotaCode ? { code: err.quotaCode } : {}) }));
      }).then(() => true);
    }
    if (req.method === "GET" && path === "/api/scan/progress") {
      res.writeHead(200, JSON_TYPE).end(JSON.stringify(progress ?? syncProgress));
      return Promise.resolve(true);
    }
    const route = routes[`${req.method} ${path}`];
    if (!route) {
      res.writeHead(404, JSON_TYPE).end(JSON.stringify({ error: "not found" }));
      return Promise.resolve(true);
    }
    const enqueue = (machines, arg) => {
      const done = queue.then(async () => {
        try {
          const body = JSON.stringify(await route(url, machines, arg));
          res.writeHead(200, JSON_TYPE).end(body);
        } catch (err) {
          res.writeHead(err?.status ?? 500, JSON_TYPE).end(JSON.stringify({ error: err.message, ...(err.quotaCode ? { code: err.quotaCode } : {}) }));
        }
      });
      queue = done;
      return done;
    };
    if (req.method === "POST" && path === "/api/settings") {
      return readJsonBody(req).then((body) => {
        if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "autoScan")) {
          throw Object.assign(new Error("expected { autoScan }"), { status: 400 });
        }
        try {
          return normalizeAutoScan(body.autoScan, "request");
        } catch (err) {
          throw Object.assign(new Error(err.message), { status: 400 });
        }
      }).then((next) => enqueue([], next), (err) => {
        res.writeHead(err?.status ?? 500, JSON_TYPE).end(JSON.stringify({ error: err.message }));
      }).then(() => true);
    }
    const synced = req.method === "POST" && path === "/api/scan" && url.searchParams.get("machines") === "1";
    return (synced ? sync().then(enqueue) : enqueue([])).then(() => true);
  };
  handler.stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  return handler;
}
