// Usage rows shared by the `usage` command and the dashboard, so their totals cannot differ.
import { statSync } from "node:fs";
import { normalizeProjectAliases } from "./config.mjs";
import { fallbackProjectId } from "./project-identity.mjs";
import { familyOf, modelName, providerLabel, summaryRequestId } from "./providers/index.mjs";
import { zoner } from "./zone.mjs";
import { cacheSaving, costKinds, priceAt, readPrices, requestCost, usageKinds } from "./prices.mjs";
import { CAUSES, summaryFilter } from "./rebuilds.mjs";
import { BUCKETS, PARTS, REPLAY, bucketOf, compactionsOf, constantsOf, contextOf, levelsOf, replay, summaryCosts } from "./context.mjs";

export { modelName };

// Effort levels from least to most; an unknown value sorts after them as written, a missing one last.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const effortOrder = (a, b) => {
  const r = (e) => (EFFORTS.includes(e) ? EFFORTS.indexOf(e) : e ? EFFORTS.length : EFFORTS.length + 1);
  return r(a) - r(b) || a.localeCompare(b);
};

// The rebuild figures of one request as a vector: [count, rewritten tokens, extra cost] per cause in CAUSES order,
// then the idle gaps from 5 to 15 minutes, from 15 to 60 minutes and over an hour. Facts sum these vectors.
const RB_GAPS = CAUSES.length * 3;
const gapBucket = (seconds) => (seconds < 900 ? 0 : seconds <= 3600 ? 1 : 2);
function rebuildVector(r) {
  if (!r.rebuild) return null;
  const v = new Array(RB_GAPS + 3).fill(0);
  const at = CAUSES.indexOf(r.rebuild) * 3;
  v[at] = 1;
  v[at + 1] = r.cache_write > 0 ? r.cache_write : r.input;
  v[at + 2] = r.rebuild_extra ?? 0;
  if (r.rebuild === "idle") v[RB_GAPS + gapBucket(r.rebuild_gap)] = 1;
  return v;
}

// Per cause what the facts hold: { n, tokens, extra }, and for idle the three gap counts.
export function rebuildTotals(F) {
  const v = new Array(RB_GAPS + 3).fill(0);
  for (const f of F) if (f.rb) f.rb.forEach((x, i) => { v[i] += x; });
  const out = Object.fromEntries(CAUSES.map((c, i) => [c, { n: v[i * 3], tokens: v[i * 3 + 1], extra: v[i * 3 + 2] }]));
  out.idle.gaps = v.slice(RB_GAPS);
  return out;
}

const dayAdd = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const mostOf = (map) => [...map].sort((a, b) => b[1] - a[1])[0]?.[0];

// A host cost key names a model id, sometimes with a suffix such as "[1m]"; match it to the session's requests.
function spreadTargets(key, reqs) {
  const exact = reqs.filter((r) => r.model === key);
  if (exact.length) return exact;
  const bare = key.replace(/\[.*\]$/, "");
  const stripped = reqs.filter((r) => r.model === bare);
  if (stripped.length) return stripped;
  const family = familyOf(key);
  return reqs.filter((r) => r.family === family);
}

const sqliteTsOrder = (a, b) => (a.ts == null ? (b.ts == null ? 0 : -1) : b.ts == null ? 1 : a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0) || a.line - b.line;

const BATCH_SIZE = 500;

function dbIdentity(db, config) {
  if (config?.database && config.database !== ":memory:") {
    return statSync(config.database, { throwIfNoEntry: false })?.ino ?? null;
  }
  return db;
}

function globalKeyOf(config, prices) {
  return JSON.stringify({ zone: config.timeZone ?? null, prices });
}

// Deterministic 31-bit FNV-1a + Murmur3 fmix32 hash over all column values of a row, for exact SQLite SUM() aggregation.
function rowHash(...args) {
  let h = 0x811c9dc5;
  for (let i = 0; i < args.length; i++) {
    const v = args[i];
    if (v === null || v === undefined) {
      h = Math.imul(h ^ 0x100, 0x01000193);
    } else {
      const s = String(v);
      h = Math.imul(h ^ (typeof v === "number" ? 0x101 : 0x102), 0x01000193);
      h = Math.imul(h ^ s.length, 0x01000193);
      for (let j = 0; j < s.length; j++) h = Math.imul(h ^ s.charCodeAt(j), 0x01000193);
    }
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h & 0x7fffffff;
}

// Per-session fingerprints across every table/column that loadRows and effortRuns read.
// ponytail: summing 31-bit per-row hashes can theoretically collide; upgrading to SQLite triggers
// maintaining a dirty_sessions table removes that ceiling without scanning tables.
function sessionFingerprints(db, sessionRows, fileOf, reverseCopies) {
  db.function("row_hash", { deterministic: true, varargs: true }, rowHash);
  const mapRows = (sql) => new Map(db.prepare(sql).all().map((r) => [r.session_id, [r.n, r.h]]));
  const req = mapRows(`SELECT session_id, COUNT(*) n,
    CAST(SUM(row_hash(rowid, message_id, file_id, line, agent_id, ts, day, hour, model, family, effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h, rebuild, rebuild_gap, rebuild_extra)) AS TEXT) h
    FROM requests GROUP BY session_id`);
  const tc = mapRows(`SELECT session_id, COUNT(*) n,
    CAST(SUM(row_hash(rowid, file_id, line, name, model, is_error)) AS TEXT) h
    FROM tool_calls GROUP BY session_id`);
  const om = mapRows(`SELECT session_id, COUNT(*) n,
    CAST(SUM(row_hash(rowid, file_id, line, ts)) AS TEXT) h
    FROM owner_messages GROUP BY session_id`);
  const cp = mapRows(`SELECT session_id, COUNT(*) n,
    CAST(SUM(row_hash(rowid, uuid, file_id, line, agent_id, ts, trigger, pre_tokens, post_tokens, duration_ms)) AS TEXT) h
    FROM compactions GROUP BY session_id`);
  const fl = mapRows(`SELECT session_id, COUNT(*) n,
    CAST(SUM(row_hash(id, source, provider, root, path, kind, agent_id, generation, offset, lines)) AS TEXT) h
    FROM files WHERE session_id IS NOT NULL GROUP BY session_id`);

  // Attribution (tc/te/ot) and file generation/ownership follow fileOf(file_id), independent of row session_id.
  // When a canonical file is split across multiple sessions, also track its request line placement per session.
  const tcByFile = new Map(db.prepare("SELECT file_id, COUNT(*) n, CAST(SUM(row_hash(rowid, line, is_error)) AS TEXT) h FROM tool_calls GROUP BY file_id").all().map((r) => [r.file_id, [r.n, r.h]]));
  const omByFile = new Map(db.prepare("SELECT file_id, COUNT(*) n, CAST(SUM(row_hash(rowid, line)) AS TEXT) h FROM owner_messages GROUP BY file_id").all().map((r) => [r.file_id, [r.n, r.h]]));
  const filesById = new Map(db.prepare("SELECT id, row_hash(id, source, provider, root, path, kind, session_id, agent_id, generation, offset, lines) h FROM files").all().map((r) => [r.id, r.h]));
  const sessionCanonFiles = new Map();
  const canonFileSessions = new Map();
  for (const r of db.prepare("SELECT DISTINCT session_id, file_id FROM requests").all()) {
    const cfid = fileOf(r.file_id);
    let sSet = sessionCanonFiles.get(r.session_id);
    if (!sSet) sessionCanonFiles.set(r.session_id, (sSet = new Set()));
    sSet.add(cfid);
    let fSet = canonFileSessions.get(cfid);
    if (!fSet) canonFileSessions.set(cfid, (fSet = new Set()));
    fSet.add(r.session_id);
  }
  const splitCanonFiles = new Set();
  const splitFilePlacement = new Map();
  for (const [cfid, sSet] of canonFileSessions) {
    if (sSet.size <= 1) continue;
    splitCanonFiles.add(cfid);
    const fids = reverseCopies.get(cfid) ?? [cfid];
    const rows = db.prepare(`SELECT rowid, session_id, file_id, line FROM requests WHERE file_id IN (${fids.map(() => "?").join(",")}) ORDER BY line, rowid, session_id`).all(...fids);
    splitFilePlacement.set(cfid, rows);
  }

  const fps = new Map();
  for (const s of sessionRows) {
    const cfids = sessionCanonFiles.get(s.id);
    const attrFp = [];
    if (cfids) {
      for (const cfid of [...cfids].sort((a, b) => a - b)) {
        for (const fid of reverseCopies.get(cfid) ?? [cfid]) {
          attrFp.push([fid, filesById.get(fid) ?? null, tcByFile.get(fid) ?? null, omByFile.get(fid) ?? null]);
        }
        const split = splitFilePlacement.get(cfid);
        if (split) attrFp.push(["split", cfid, split]);
      }
    }
    fps.set(s.id, JSON.stringify([
      s.source, s.root, s.provider, s.project, s.project_id, s.title, s.sdk_title, s.first_ts, s.last_ts, s.first_req,
      s.cost, s.cost_incomplete, s.cost_estimated, s.price_check, s.api_ms, s.tool_ms,
      s.lines_added, s.lines_removed, s.model_cost, s.model_tokens,
      req.get(s.id) ?? null, tc.get(s.id) ?? null, om.get(s.id) ?? null, cp.get(s.id) ?? null, fl.get(s.id) ?? null,
      attrFp,
    ]));
  }
  return { fps, splitCanonFiles };
}

function groupBySession(rows) {
  const map = new Map();
  for (const r of rows) (map.get(r.session_id) ?? map.set(r.session_id, []).get(r.session_id)).push(r);
  return map;
}

// Resolve tc/te/ot attribution across all requests in each canonical file, matching main's global (line, rowid) order.
function attributeByFile(byFile, toolCalls, ownerMsgs, fileOf) {
  for (const list of byFile.values()) list.sort((a, b) => a.line - b.line || a.rowid - b.rowid);
  const before = (file, line) => {
    const list = byFile.get(file) ?? [];
    let lo = 0, hi = list.length - 1, k = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (list[mid].line <= line) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    return k;
  };
  for (const c of toolCalls) {
    const fid = fileOf(c.file_id);
    const r = byFile.get(fid)?.[before(fid, c.line)];
    if (r) { r.tc++; r.te += c.e; }
  }
  for (const o of ownerMsgs) {
    const fid = fileOf(o.file_id);
    const r = byFile.get(fid)?.[before(fid, o.line) + 1];
    if (r) r.ot++;
  }
}

function fetchBulk(db, fileOf) {
  const allReqs = db.prepare("SELECT rowid, message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family, effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h, rebuild, rebuild_gap, rebuild_extra FROM requests").all();
  const allTc = db.prepare("SELECT file_id, line, coalesce(is_error, 0) e FROM tool_calls").all();
  const allOmAttr = db.prepare("SELECT file_id, line FROM owner_messages").all();
  const byFile = new Map();
  for (const r of allReqs) {
    r.tc = 0; r.te = 0; r.ot = 0;
    const fid = fileOf(r.file_id);
    (byFile.get(fid) ?? byFile.set(fid, []).get(fid)).push(r);
  }
  attributeByFile(byFile, allTc, allOmAttr, fileOf);

  const requests = groupBySession(allReqs);
  const tcGroupRows = db.prepare("SELECT session_id, name, COUNT(*) n, SUM(coalesce(is_error, 0)) e FROM tool_calls GROUP BY session_id, name").all();
  const toolCounts = groupBySession(tcGroupRows);
  const omRows = db.prepare("SELECT session_id, ts FROM owner_messages").all();
  const ownerMsgs = groupBySession(omRows);
  const cpRows = db.prepare("SELECT uuid, session_id, agent_id, line, ts, trigger, pre_tokens, post_tokens, duration_ms FROM compactions").all();
  const compactions = groupBySession(cpRows);
  const rowsRead = allReqs.length + allTc.length + allOmAttr.length + cpRows.length;

  return {
    rowsRead,
    get: (id) => ({
      reqs: requests.get(id) ?? [],
      toolCounts: toolCounts.get(id) ?? [],
      ownerMsgs: ownerMsgs.get(id) ?? [],
      comps: compactions.get(id) ?? [],
    }),
  };
}

function queryInBatches(db, ids, buildSql) {
  const out = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    for (const row of db.prepare(buildSql(placeholders)).all(...chunk)) out.push(row);
  }
  return out;
}

function fetchBatched(db, dirtyIds, fileOf, reverseCopies, splitCanonFiles) {
  const reqRows = queryInBatches(db, dirtyIds, (ph) => `SELECT rowid, message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family, effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h, rebuild, rebuild_gap, rebuild_extra FROM requests WHERE session_id IN (${ph})`);
  const tcGroupRows = queryInBatches(db, dirtyIds, (ph) => `SELECT session_id, name, COUNT(*) n, SUM(coalesce(is_error, 0)) e FROM tool_calls WHERE session_id IN (${ph}) GROUP BY session_id, name`);
  const omRows = queryInBatches(db, dirtyIds, (ph) => `SELECT session_id, ts FROM owner_messages WHERE session_id IN (${ph})`);
  const cpRows = queryInBatches(db, dirtyIds, (ph) => `SELECT uuid, session_id, agent_id, line, ts, trigger, pre_tokens, post_tokens, duration_ms FROM compactions WHERE session_id IN (${ph})`);

  const canonFids = new Set(reqRows.map((r) => fileOf(r.file_id)));
  const allFids = [];
  const splitFids = [];
  for (const cfid of canonFids) {
    const fids = reverseCopies.get(cfid) ?? [cfid];
    for (const fid of fids) {
      allFids.push(fid);
      if (splitCanonFiles.has(cfid)) splitFids.push(fid);
    }
  }

  const attrTc = allFids.length ? queryInBatches(db, allFids, (ph) => `SELECT file_id, line, coalesce(is_error, 0) e FROM tool_calls WHERE file_id IN (${ph})`) : [];
  const attrOm = allFids.length ? queryInBatches(db, allFids, (ph) => `SELECT file_id, line FROM owner_messages WHERE file_id IN (${ph})`) : [];
  const splitPeerReqs = splitFids.length ? queryInBatches(db, splitFids, (ph) => `SELECT rowid, file_id, line, session_id FROM requests WHERE file_id IN (${ph})`) : [];

  const dirtySet = new Set(dirtyIds);
  const byFile = new Map();
  for (const r of reqRows) {
    r.tc = 0; r.te = 0; r.ot = 0;
    const fid = fileOf(r.file_id);
    (byFile.get(fid) ?? byFile.set(fid, []).get(fid)).push(r);
  }
  for (const pr of splitPeerReqs) {
    if (dirtySet.has(pr.session_id)) continue;
    const fid = fileOf(pr.file_id);
    (byFile.get(fid) ?? byFile.set(fid, []).get(fid)).push({ rowid: pr.rowid, file_id: pr.file_id, line: pr.line, tc: 0, te: 0, ot: 0 });
  }
  attributeByFile(byFile, attrTc, attrOm, fileOf);

  const requests = groupBySession(reqRows);
  const toolCounts = groupBySession(tcGroupRows);
  const ownerMsgs = groupBySession(omRows);
  const compactions = groupBySession(cpRows);
  const rowsRead = reqRows.length + attrTc.length + attrOm.length + cpRows.length + splitPeerReqs.length;

  return {
    rowsRead,
    get: (id) => ({
      reqs: requests.get(id) ?? [],
      toolCounts: toolCounts.get(id) ?? [],
      ownerMsgs: ownerMsgs.get(id) ?? [],
      comps: compactions.get(id) ?? [],
    }),
  };
}

// Compute everything loadRows and effortRuns need for a single session, stored with names rather than global indices.
function buildSessionPart(s, { reqs, toolCounts, ownerMsgs, comps }, prices, zone, minute) {
  const ownerTimes = [];
  for (const o of ownerMsgs) {
    if (o.ts !== null) ownerTimes.push(o.ts);
  }

  const start = s.first_ts ?? s.first_req;
  const { day, hour } = zone(start);
  const mainOut = new Map(), efforts = new Map(), familyOut = new Map(), ownOut = new Map();
  let out = 0;
  for (const r of reqs) {
    out += r.output;
    familyOut.set(r.family, (familyOut.get(r.family) ?? 0) + r.output);
    let own = ownOut.get(r.agent_id);
    if (!own) ownOut.set(r.agent_id, (own = new Map()));
    own.set(r.family, (own.get(r.family) ?? 0) + r.output);
    if (!r.is_sub) {
      mainOut.set(r.family, (mainOut.get(r.family) ?? 0) + r.output);
      if (r.effort) efforts.set(r.effort, (efforts.get(r.effort) ?? 0) + 1);
    }
  }

  const costState = s.cost === null ? "unknown" : s.cost_incomplete ? "incomplete" : s.cost_estimated ? "estimated" : "ok";
  const priceOff = s.price_check
    ? Object.entries(JSON.parse(s.price_check))
      .filter(([, c]) => !c.skipped && c.miss > 0.01)
      .map(([model]) => model)
      .sort((a, b) => a.localeCompare(b))
    : [];
  const sessionEffort = mostOf(efforts) ?? "";
  const parentFamily = mainOut.size ? mostOf(mainOut) : null;
  const unpriced = [];

  // Spread each model's host cost over that model's requests by their tokens priced on their day,
  // so a later price never moves cost between earlier days; a model without a price row is spread by output tokens.
  // Cost is split into reading the context, writing the cache, output and web search: web search is what the host
  // charged a model that searched the web beyond its tokens priced from the host record.
  const costOf = new Map();
  const kindsOf = new Map();
  const unplaced = [];
  const tokens = s.model_tokens ? JSON.parse(s.model_tokens) : {};
  for (const [key, value] of Object.entries(s.model_cost ? JSON.parse(s.model_cost) : {})) {
    if (!value) continue;
    const u = tokens[key], row = u && priceAt(prices, key, day);
    const host = row ? usageKinds(row.p, u) : null;
    const priced0 = host ? host.reduce((a, b) => a + b, 0) : 0;
    const web = host && u.web ? Math.max(0, value - priced0) : 0;
    const targets = spreadTargets(key, reqs);
    // A model the host charged with no request in the transcript is split by the host record's own tokens.
    if (!targets.length) unplaced.push([key, value, host && priced0 ? [...host.map((x) => (x * (value - web)) / priced0), web] : null]);
    const rows = targets.map((r) => priceAt(prices, r.model, r.day));
    const priced = rows.every(Boolean);
    if (!priced) for (const r of targets) if (!unpriced.includes(r.model)) unpriced.push(r.model);
    const weight = targets.map((r, k) => (priced ? requestCost(rows[k].p, r) : r.output));
    const total = weight.reduce((a, b) => a + b, 0);
    targets.forEach((r, k) => {
      const share = value * (total ? weight[k] / total : 1 / targets.length);
      costOf.set(r, (costOf.get(r) ?? 0) + share);
      // The share split as the price table splits the request, after its part of the web search.
      if (priced && weight[k]) {
        const kinds = costKinds(rows[k].p, r), had = kindsOf.get(r) ?? [0, 0, 0, 0], tok = share * (1 - web / value);
        kindsOf.set(r, had.map((x, j) => x + (j < 3 ? (tok * kinds[j]) / weight[k] : share - tok)));
      }
    });
  }

  const facts = new Map();
  const put = (d, h, family, sub, effort, add, rb = null, kinds = null) => {
    const key = `${d}|${h}|${family}|${sub}|${effort}`;
    const f = facts.get(key) ?? facts.set(key, { d, h, family, sub, e: effort, q: 0, i: 0, o: 0, cr: 0, cw: 0, th: 0, c: 0, sv: 0, tc: 0, te: 0, ot: 0, rb: null, k: null }).get(key);
    for (const [k, v] of Object.entries(add)) f[k] += v;
    if (kinds) {
      f.k ??= [0, 0, 0, 0];
      kinds.forEach((x, j) => { f.k[j] += x; });
    }
    if (rb) {
      f.rb ??= new Array(rb.length).fill(0);
      rb.forEach((x, k) => { f.rb[k] += x; });
    }
  };

  // Context rows: per session, day, model and effort, the cost of reading the context by context size (the last part is
  // a cost the host charged with no request, whose context is unknown), the requests per size, and the replay.
  const ctxRows = new Map();
  const ctxRow = (d, family, effort) => {
    const key = `${d}|${family}|${effort}`;
    return ctxRows.get(key) ?? ctxRows.set(key, { key, d, family, e: effort, b: new Array(BUCKETS + 1).fill(0), n: new Array(BUCKETS).fill(0) }).get(key);
  };
  for (const r of reqs) {
    const p = priceAt(prices, r.model, r.day);
    put(r.day, r.hour, r.family, r.is_sub, r.effort ?? "", { q: 1, i: r.input, o: r.output, cr: r.cache_read, cw: r.cache_write, th: r.thinking, c: costOf.get(r) ?? 0, sv: p ? cacheSaving(p.p, r) : 0, tc: r.tc, te: r.te, ot: r.ot }, rebuildVector(r), kindsOf.get(r));
    const x = ctxRow(r.day, r.family, r.effort ?? ""), k = bucketOf(contextOf(r));
    x.b[k] += kindsOf.get(r)?.[0] ?? 0;
    x.n[k]++;
  }
  // A model the host charged with no request in the transcript lands on the session's first hour.
  for (const [key, value, kinds] of unplaced) {
    const family = key === "unknown" ? mostOf(mainOut) ?? "unknown" : familyOf(key);
    put(day, hour, family, 0, sessionEffort, { c: value }, null, kinds);
    if (kinds) ctxRow(day, family, sessionEffort).b[BUCKETS] += kinds[0];
  }

  // Compactions around requests and summary costs.
  const aroundRows = comps.length ? compactionsOf(reqs, comps, ownerTimes) : [];
  const costs = !s.cost_incomplete && s.model_cost ? JSON.parse(s.model_cost) : null;
  const sumMap = comps.length ? summaryCosts(aroundRows, s.model_tokens ? JSON.parse(s.model_tokens) : null, costs, (key) => spreadTargets(key, reqs), prices, day) : new Map();
  const requestsById = new Map(comps.length ? reqs.map((r) => [r.message_id, r]) : []);
  const compactions = aroundRows.map((x) => {
    const summaryId = summaryRequestId(s.provider, x.c.uuid);
    const summary = summaryId === null ? null : requestsById.get(summaryId);
    const at = summary ?? x.before ?? x.after, family = at?.family ?? (mainOut.size ? mostOf(mainOut) : "unknown");
    const price = summary && priceAt(prices, summary.model, summary.day);
    // Price the recorded call on its own, even when another request leaves the session's cost unknown.
    const sumCost = summaryId === null ? sumMap.get(x)?.cost ?? null : price ? requestCost(price.p, summary) : null;
    return {
      d: x.c.ts ? zone(x.c.ts).day : day, family, e: at?.effort ?? sessionEffort, sub: x.sub ? 1 : 0,
      auto: x.c.trigger === "auto" ? 1 : x.c.trigger === "manual" ? 0 : null, pre: x.c.pre_tokens, post: x.c.post_tokens, wait: x.c.duration_ms,
      kept: x.after ? contextOf(x.after) : null, nth: x.nth, next: x.next, turns: x.turns, tail: x.tail,
      sumCost, estimate: summaryId === null, rb: x.after?.rebuild === "compaction" ? x.after.rebuild_extra ?? 0 : 0,
      beforeRequest: x.adjacent ? contextOf(x.before) : null,
    };
  });

  // Compact main thread kept for replay() when global constants/levels change, plus effortRuns in SQLite (ts, line) order.
  const mainReqs = reqs.filter((r) => !r.is_sub);
  const effortRuns = [];
  for (const r of [...mainReqs].sort(sqliteTsOrder)) {
    const level = r.effort || "unknown";
    const last = effortRuns[effortRuns.length - 1];
    if (last?.level === level) last.requests++;
    else effortRuns.push({ level, requests: 1 });
  }
  const isSummary = summaryFilter(comps);
  const main = mainReqs
    .filter((r) => !isSummary(r))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.line - b.line)
    .map((r) => ({
      ts: r.ts, model: r.model, day: r.day, family: r.family, effort: r.effort ?? "",
      input: r.input, cache_read: r.cache_read, cache_write: r.cache_write, cache_write_1h: r.cache_write_1h, rebuild: r.rebuild,
    }));
  const mainFamilies = [...new Set(main.map((r) => r.family))];
  const compactionTimes = aroundRows.filter((x) => !x.sub).map((x) => Date.parse(x.c.ts));

  const tools = {};
  for (const c of toolCounts) tools[c.name] = [c.n, c.e];

  return {
    session: {
      id: s.id, provider: s.provider, source: s.source, root: s.root, rawProject: s.project_id ?? fallbackProjectId(s.source, s.project),
      projectName: s.project ?? "(no project)", title: s.title ?? "", sdk: Boolean(s.sdk_title), day, hour, min: Number(minute.format(new Date(start))),
      dur: s.last_ts && s.first_ts ? (Date.parse(s.last_ts) - Date.parse(s.first_ts)) / 60000 : 0,
      api: (s.api_ms ?? 0) / 1000, tool: (s.tool_ms ?? 0) / 1000, owner: ownerMsgs.length, compact: comps.length,
      la: s.lines_added ?? 0, lr: s.lines_removed ?? 0, parentFamily, effort: sessionEffort,
      cost: s.cost, costState, out, unpriced, priceOff,
    },
    familyOut,
    ownOut,
    facts: [...facts.values()],
    ctxRows: [...ctxRows.values()],
    aroundRows,
    summaries: [...sumMap.entries()],
    compactions,
    main,
    mainFamilies,
    compactionTimes,
    replayKey: null,
    replayByCtxKey: new Map(),
    tools,
    effortRuns,
  };
}

// Rows in the shapes the dashboard's views read: sessions, facts, subagents, tools, skills, compactions and context rows.
export function loadRows(db, config, now = new Date(), cache = null) {
  const zone = zoner(config.timeZone);
  const minute = new Intl.DateTimeFormat("en-GB", { timeZone: config.timeZone, minute: "2-digit" });
  const prices = readPrices(config).rows;

  if (cache) {
    const gk = globalKeyOf(config, prices);
    const dbId = dbIdentity(db, config);
    if (cache.globalKey !== gk || cache.dbId !== dbId) {
      cache.sessions = new Map();
      cache.globalKey = gk;
      cache.dbId = dbId;
    }
    cache.sessions ??= new Map();
  }

  const sessionRows = db.prepare(`SELECT s.*, (SELECT MIN(ts) FROM requests r WHERE r.session_id = s.id) first_req
    FROM sessions s ORDER BY coalesce(s.first_ts, first_req)`).all().filter((s) => s.first_ts || s.first_req);

  const copies = new Map();
  const reverseCopies = new Map();
  for (const g of db.prepare("SELECT group_concat(id) ids FROM files GROUP BY provider, session_id, agent_id HAVING COUNT(*) > 1 AND COUNT(*) = COUNT(DISTINCT source || '/' || root)").all()) {
    const ids = g.ids.split(",").map(Number);
    reverseCopies.set(ids[0], ids);
    for (const id of ids) copies.set(id, ids[0]);
  }
  const fileOf = (id) => copies.get(id) ?? id;

  const sessionCache = cache ? cache.sessions : new Map();
  let dirty = sessionRows;
  let fps = null;
  let splitCanonFiles = new Set();
  if (cache) {
    ({ fps, splitCanonFiles } = sessionFingerprints(db, sessionRows, fileOf, reverseCopies));
    const active = new Set(fps.keys());
    for (const id of sessionCache.keys()) if (!active.has(id)) sessionCache.delete(id);
    dirty = sessionRows.filter((s) => sessionCache.get(s.id)?.fp !== fps.get(s.id));
  }

  let rowsRead = 0;
  if (dirty.length > 0) {
    const isFull = !cache || dirty.length === sessionRows.length;
    const fetched = isFull ? fetchBulk(db, fileOf) : fetchBatched(db, dirty.map((s) => s.id), fileOf, reverseCopies, splitCanonFiles);
    rowsRead = fetched.rowsRead;
    for (const s of dirty) {
      const part = buildSessionPart(s, fetched.get(s.id), prices, zone, minute);
      sessionCache.set(s.id, { fp: fps ? fps.get(s.id) : null, part });
    }
  }

  const parts = sessionRows.map((s) => sessionCache.get(s.id).part);

  // Every compaction with the requests around it, and what its summary request cost, before any session is placed:
  // where compaction fires now and what one takes come from all of them.
  const allAround = [];
  const summaries = new Map();
  for (const part of parts) {
    for (const x of part.aroundRows) allAround.push(x);
    for (const [x, v] of part.summaries) summaries.set(x, v);
  }
  const { levels, fallback } = levelsOf(allAround);
  const levelOf = (family) => levels[family] ?? fallback;
  const constants = constantsOf(allAround, summaries);
  // The fallback for host summaries is the average of their family's host estimates.
  const familyCost = new Map();
  for (const [x, v] of summaries) { const a = familyCost.get(x.before.family) ?? familyCost.set(x.before.family, [0, 0]).get(x.before.family); a[0] += v.cost; a[1]++; }

  // Recompute replay() only for dirty sessions or sessions whose constants/levels changed.
  let replayedCount = 0;
  const constCache = new Map();
  const constJson = (f) => constCache.get(f) ?? constCache.set(f, JSON.stringify(constants(f))).get(f);
  for (const part of parts) {
    if (!part.main.length) continue;
    const rk = part.mainFamilies.map((f) => `${f}:${levelOf(f) ?? ""}:${constJson(f)}`).join("|");
    if (part.replayKey === rk) continue;
    const replayed = replay(part.main, part.compactionTimes, prices, constants, levelOf);
    const byKey = new Map();
    for (const r of part.main) {
      const v = replayed.get(r);
      if (!v) continue;
      const key = `${r.day}|${r.family}|${r.effort}`;
      let acc = byKey.get(key);
      if (!acc) byKey.set(key, (acc = new Array(REPLAY * PARTS).fill(0)));
      for (let j = 0; j < v.length; j++) acc[j] += v[j];
    }
    part.replayByCtxKey = byKey;
    part.replayKey = rk;
    replayedCount++;
  }

  // Families ordered by output over all data, breaking ties by first request rowid, so a family keeps its color under every filter.
  const families = db.prepare("SELECT family FROM requests GROUP BY family ORDER BY SUM(output) DESC, MIN(rowid) ASC").all().map((r) => r.family);
  const modelIdx = (family) => {
    if (!families.includes(family)) families.push(family);
    return families.indexOf(family);
  };

  const projectAliases = normalizeProjectAliases(config.projectAliases, config.configPath ?? "config");
  const projectOut = new Map(), namesById = new Map(), canonicalNamesById = new Map(), allNamesById = new Map();
  for (const part of parts) {
    const raw = part.session.rawProject;
    const id = Object.hasOwn(projectAliases, raw) ? projectAliases[raw] : raw;
    projectOut.set(id, (projectOut.get(id) ?? 0) + part.session.out);
    const name = part.session.projectName;
    if (!namesById.has(id) || name.localeCompare(namesById.get(id)) < 0) namesById.set(id, name);
    if (raw === id && (!canonicalNamesById.has(id) || name.localeCompare(canonicalNamesById.get(id)) < 0)) canonicalNamesById.set(id, name);
    let set = allNamesById.get(id);
    if (!set) allNamesById.set(id, (set = new Set()));
    set.add(name);
  }
  const projectIds = [...projectOut.keys()].sort((a, b) => projectOut.get(b) - projectOut.get(a) || a.localeCompare(b));
  const projectNames = projectIds.map((id) => canonicalNamesById.get(id) ?? namesById.get(id));
  const projectAllNames = projectIds.map((id) => [...allNamesById.get(id)].sort((a, b) => a.localeCompare(b)));
  const counts = new Map();
  for (const name of projectNames) counts.set(name, (counts.get(name) ?? 0) + 1);
  // Full identities make collisions clear; a final collision guard handles names that contain label punctuation.
  const usedLabels = new Set();
  const projects = projectIds.map((id, i) => {
    let label = projectNames[i];
    if (counts.get(label) > 1) label = `${label} (${id.startsWith("git:") ? id.slice(4) : id})`;
    if (usedLabels.has(label)) label = `${label} [${id}]`;
    while (usedLabels.has(label)) label += " ";
    usedLabels.add(label); return label;
  });

  const providerOut = new Map();
  for (const part of parts) providerOut.set(part.session.provider, (providerOut.get(part.session.provider) ?? 0) + part.session.out);
  const providerKeys = [...providerOut.keys()].sort((a, b) => providerOut.get(b) - providerOut.get(a) || a.localeCompare(b));
  const providers = providerKeys.map(providerLabel);
  // Where a session ran: this machine ("local", always first), then every registered machine, every label of an extra
  // root here and any other source seen. A root without a label, or no longer configured, is this machine.
  const labels = new Map(Object.entries(config.providers ?? {}).flatMap(([name, p]) => (p.roots ?? []).filter((r) => r.label).map((r) => [`${name}/${r.key}`, r.label])));
  // A session counted from an extra root with no label, or one no longer configured (a folder that moved), takes the
  // label of another root that holds it.
  const labelled = new Map(!labels.size ? [] : db.prepare("SELECT provider, session_id, root FROM files WHERE source = 'local' AND kind = 'main' AND root <> '' ORDER BY root DESC").all()
    .filter((f) => labels.has(`${f.provider}/${f.root}`)).map((f) => [f.session_id, labels.get(`${f.provider}/${f.root}`)]));
  const placeOf = (s) => (s.source !== "local" ? s.source
    : labels.get(`${s.provider}/${s.root}`) ?? (s.root ? labelled.get(s.id) : null) ?? "local");
  const machineNames = [...new Set(["local", ...Object.keys(config.machines ?? {}), ...labels.values(), ...parts.map((p) => p.session.source)])];

  const sessions = [];
  const factList = [];
  const ctxList = [];
  const compactionList = [];
  const index = new Map();
  const tools = [];
  const ownOut = new Map();

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i], s = part.session;
    index.set(s.id, i);
    ownOut.set(s.id, part.ownOut);
    const pid = Object.hasOwn(projectAliases, s.rawProject) ? projectAliases[s.rawProject] : s.rawProject;
    sessions.push({
      id: s.id, pr: providerKeys.indexOf(s.provider), mc: machineNames.indexOf(placeOf(s)), p: projectIds.indexOf(pid), title: s.title, sdk: s.sdk,
      day: s.day, hour: s.hour, min: s.min, dur: s.dur, api: s.api, tool: s.tool, owner: s.owner, compact: s.compact,
      la: s.la, lr: s.lr, parent: s.parentFamily ? modelIdx(s.parentFamily) : -1, effort: s.effort,
      subs: [], cost: s.cost, costState: s.costState, out: s.out, unpriced: s.unpriced, priceOff: s.priceOff,
    });
    for (const f of part.facts) {
      factList.push({
        s: i, d: f.d, h: f.h, m: modelIdx(f.family), sub: f.sub, e: f.e,
        q: f.q, i: f.i, o: f.o, cr: f.cr, cw: f.cw, th: f.th, c: f.c, sv: f.sv, tc: f.tc, te: f.te, ot: f.ot, rb: f.rb, k: f.k,
      });
    }
    for (const x of part.ctxRows) {
      ctxList.push({
        s: i, d: x.d, m: modelIdx(x.family), e: x.e, b: x.b, n: x.n, r: part.replayByCtxKey.get(x.key) ?? null,
      });
    }
    for (const c of part.compactions) {
      const avg = c.estimate && familyCost.get(c.family);
      compactionList.push({
        s: i, d: c.d, m: modelIdx(c.family), e: c.e, sub: c.sub, auto: c.auto, pre: c.pre, post: c.post, wait: c.wait,
        kept: c.kept, nth: c.nth, next: c.next, turns: c.turns, tail: c.tail,
        sum: c.sumCost !== null ? c.sumCost : avg ? avg[0] / avg[1] : null, rb: c.rb, beforeRequest: c.beforeRequest,
      });
    }
    tools.push(part.tools);
  }

  // One row per subagent, however many sources hold its transcript.
  const subs = db.prepare(`SELECT f.agent_id, f.session_id, a.type, a.tool_use_id, (SELECT model FROM tool_calls t WHERE t.id = a.tool_use_id) parent_model, MIN(f.id) first
    FROM files f LEFT JOIN subagents a ON a.agent_id = f.agent_id WHERE f.kind = 'sub' GROUP BY f.provider, f.session_id, f.agent_id ORDER BY first`).all();
  const subagents = [];
  for (const a of subs) {
    const i = index.get(a.session_id);
    if (i === undefined) continue;
    const own = ownOut.get(a.session_id)?.get(a.agent_id) ?? new Map();
    sessions[i].subs.push(subagents.length);
    subagents.push({ s: i, type: a.type ?? "unknown", m: own.size ? modelIdx(mostOf(own)) : -1, parent: a.parent_model ? modelIdx(familyOf(a.parent_model)) : -1, o: [...own.values()].reduce((n, v) => n + v, 0) });
  }

  const skillUses = db.prepare("SELECT session_id, name, via, source, is_error, ts FROM skills").all();
  const { skills, skillSources } = skillsBySession(skillUses, sessions.length, index, zone);

  if (cache) {
    cache.stats = { total: sessionRows.length, recomputed: dirty.length, replayed: replayedCount, rowsRead };
    cache.effortRuns = new Map(parts.map((p) => [p.session.id, p.effortRuns]));
  }

  const today = zone(now.toISOString()).day;
  return {
    models: families.map(modelName), providers, providerKeys, machineNames, projects, projectIds, projectNames, projectAllNames, projectAliases, sessions, facts: factList, subagents, tools, skills, skillSources, today,
    compactions: compactionList, context: ctxList, levels: Object.fromEntries(families.map((fam, m) => [m, levelOf(fam)])),
    first: factList.reduce((a, f) => (f.d < a ? f.d : a), today), scanned: now.toISOString(),
  };
}

// Where skills come from, in the order they are listed.
export const SKILL_SOURCES = ["project", "personal", "plugin", "builtin", "other"];

// Per session, each skill's [typed as a command, called by the agent, failed calls, last day used]; and each skill's source.
// A call the host loaded no folder for takes the source the same skill shows elsewhere. A typed command counts only
// when it is a skill: the host loaded one for it, or the agent called a skill of that name.
function skillsBySession(uses, count, index, zone) {
  const seen = new Map();
  for (const u of uses) {
    const m = seen.get(u.name) ?? seen.set(u.name, new Map()).get(u.name);
    if (u.source) m.set(u.source, (m.get(u.source) ?? 0) + 1);
  }
  const isSkill = new Set(uses.filter((u) => u.source || u.via === "agent").map((u) => u.name));
  const skillSources = {};
  for (const name of isSkill) skillSources[name] = mostOf(seen.get(name)) ?? "other";
  const skills = Array.from({ length: count }, () => ({}));
  for (const u of uses) {
    const i = index.get(u.session_id);
    if (i === undefined || !isSkill.has(u.name)) continue;
    const r = skills[i][u.name] ?? (skills[i][u.name] = [0, 0, 0, ""]);
    r[u.via === "command" ? 0 : 1]++;
    r[2] += u.is_error ? 1 : 0;
    const day = u.ts ? zone(u.ts).day : "";
    if (day > r[3]) r[3] = day;
  }
  return { skills, skillSources };
}

// The window and filters of a `usage` call, resolved against the rows.
export function window(rows, { days, since, until }) {
  if (since || until) return { from: since ?? rows.first, to: until ?? rows.today };
  const n = Number(days ?? 14);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--days needs a positive whole number, got ${days}`);
  return { from: dayAdd(rows.today, -(n - 1)), to: rows.today };
}

export function slice(rows, { from, to, project = -1, model = -1, effort = null, provider = -1, machine = -1 }) {
  return rows.facts.filter((f) => f.d >= from && f.d <= to && (project < 0 || rows.sessions[f.s].p === project) && (model < 0 || f.m === model) && (effort === null || f.e === effort) && (provider < 0 || rows.sessions[f.s].pr === provider) && (machine < 0 || rows.sessions[f.s].mc === machine));
}

export function totals(rows, F) {
  const a = { q: 0, i: 0, o: 0, th: 0, cr: 0, cw: 0, c: 0 };
  const sess = new Set();
  for (const f of F) {
    for (const k of Object.keys(a)) a[k] += f[k];
    sess.add(f.s);
  }
  const ss = [...sess].map((s) => rows.sessions[s]);
  // Speed counts only sessions that record API time (host cost-state, or provisional api-request spans while running).
  const timed = ss.filter((s) => s.api > 0), api = timed.reduce((n, s) => n + s.api, 0);
  return { ...a, tokens: a.i + a.cr + a.cw + a.o, rebuild: rebuildTotals(F), sessions: sess.size, hit: a.cr / (a.cr + a.cw + a.i || 1), tps: api ? timed.reduce((n, s) => n + s.out, 0) / api : null, costGaps: ss.filter((s) => s.costState !== "ok"),
    unpriced: [...new Set(ss.flatMap((s) => s.unpriced))].sort() };
}

// Rows of one grouping. Each row carries the token totals of its facts plus its label.
export function groupBy(rows, F, by) {
  const keyOf = {
    day: (f) => f.d,
    hour: (f) => f.h,
    model: (f) => rows.models[f.m],
    provider: (f) => rows.providers[rows.sessions[f.s].pr],
    machine: (f) => rows.machineNames[rows.sessions[f.s].mc],
    effort: (f) => f.e || "unknown",
    project: (f) => rows.projectIds[rows.sessions[f.s].p],
    session: (f) => f.s,
  }[by];
  if (!keyOf) throw new Error(`--by takes day, model, provider, machine, effort, project, session, hour, tool, skill or subagent, got ${by}`);
  const groups = new Map();
  for (const f of F) {
    const k = keyOf(f);
    (groups.get(k) ?? groups.set(k, []).get(k)).push(f);
  }
  return [...groups].map(([key, list]) => ({ key, ...(by === "project" ? { label: rows.projects[rows.projectIds.indexOf(key)] } : {}), ...totals(rows, list) }));
}

// Tool calls and subagents of the sessions that have requests in the window.
export function toolRows(rows, F) {
  const out = new Map();
  for (const s of new Set(F.map((f) => f.s))) {
    for (const [name, [n, e]] of Object.entries(rows.tools[s])) {
      const r = out.get(name) ?? out.set(name, { key: name, calls: 0, errors: 0 }).get(name);
      r.calls += n;
      r.errors += e;
    }
  }
  return [...out.values()].sort((a, b) => b.calls - a.calls);
}

// Skills used in the sessions that have requests in the window, by source and then most used first.
export function skillRows(rows, F) {
  const out = new Map();
  for (const s of new Set(F.map((f) => f.s))) {
    for (const [name, [command, agent, errors, last]] of Object.entries(rows.skills[s])) {
      const r = out.get(name) ?? out.set(name, { key: name, source: rows.skillSources[name], uses: 0, command: 0, agent: 0, errors: 0, sessions: 0, last: "" }).get(name);
      r.uses += command + agent;
      r.command += command;
      r.agent += agent;
      r.errors += errors;
      r.sessions++;
      if (last > r.last) r.last = last;
    }
  }
  return [...out.values()].sort((a, b) => SKILL_SOURCES.indexOf(a.source) - SKILL_SOURCES.indexOf(b.source) || b.uses - a.uses || a.key.localeCompare(b.key));
}

export function subagentRows(rows, F) {
  const out = new Map();
  const inWindow = new Set(F.map((f) => f.s));
  for (const a of rows.subagents) {
    if (!inWindow.has(a.s)) continue;
    const r = out.get(a.type) ?? out.set(a.type, { key: a.type, count: 0, o: 0, models: {} }).get(a.type);
    r.count++;
    r.o += a.o;
    const m = a.m < 0 ? "unknown" : rows.models[a.m];
    r.models[m] = (r.models[m] ?? 0) + 1;
  }
  return [...out.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
