// Per-session values computed after every scan from the ingested rows. Cheap: one pass over sessions.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { readRegular, remoteArchives } from "./archive.mjs";
import { COPY_ORDER } from "./db.mjs";
import { repoFromUrl } from "./paths.mjs";
import { commonDirOf, normalizeRepositoryId, remoteOf, validRepositoryId, worktreePathsOf } from "./project-identity.mjs";
import { markRebuilds } from "./rebuilds.mjs";
import { zoner } from "./zone.mjs";
import { missOf, priceAt, readPrices, requestCost, usageCost } from "./prices.mjs";

const IGNORE_GIT_ROOTS = new Set(["/", homedir(), tmpdir(), "/tmp", "/var/tmp"]);
const GENERIC_DIR_RE = /^(?:repo|src|worktree|checkout|tmp|temp|home|code|docs|tests|test|scripts|tools)$/i;
const validRepoName = (n) => Boolean(n && n.length >= 3 && !n.startsWith(".") && !GENERIC_DIR_RE.test(n));
const inTmpDir = (p) => p.startsWith(tmpdir() + sep) || p.startsWith("/tmp/") || p.startsWith("/var/tmp/");

const checkExists = (p, existsCache) => {
  if (!existsCache) return existsSync(p);
  if (existsCache.has(p)) return existsCache.get(p);
  const v = existsSync(p);
  existsCache.set(p, v);
  return v;
};

function manifestNameOf(dir) {
  try {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      const n = JSON.parse(readFileSync(pkg, "utf8"))?.name;
      if (typeof n === "string" && n.trim()) return n.trim().replace(/^@[^/]+\//, "");
    }
    const py = join(dir, "pyproject.toml");
    if (existsSync(py)) {
      const text = readFileSync(py, "utf8");
      const sec = text.match(/\[(?:project|tool\.poetry)\]([\s\S]*?)(?:\n\[|$)/);
      const m = (sec ? sec[1] : text).match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      if (m) return m[1].trim();
    }
    const cargo = join(dir, "Cargo.toml");
    if (existsSync(cargo)) {
      const text = readFileSync(cargo, "utf8");
      const sec = text.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
      const m = sec?.[1].match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      if (m) return m[1].trim();
    }
    const gomod = join(dir, "go.mod");
    if (existsSync(gomod)) {
      const m = readFileSync(gomod, "utf8").match(/^\s*module\s+(\S+)/m);
      if (m) return basename(m[1].replace(/\/v\d+$/, ""));
    }
  } catch { /* ignore unreadable manifest */ }
  return null;
}

function resolveGitDirName(dir, gitDir, remoteCache = null) {
  const base = basename(dir);
  if (inTmpDir(dir) || GENERIC_DIR_RE.test(base)) {
    const orig = repoFromUrl(remoteOf(gitDir, remoteCache ?? new Map()).url);
    if (orig && !GENERIC_DIR_RE.test(orig)) return orig;
    const man = manifestNameOf(dir);
    if (man && !GENERIC_DIR_RE.test(man)) return man;
  }
  return base;
}

function gitRepoOf(p, gitCache = null, existsCache = null) {
  if (!p) return null;
  if (gitCache?.has(p)) return gitCache.get(p);
  const save = (val) => {
    gitCache?.set(p, val);
    return val;
  };
  if (!checkExists(p, existsCache)) return save(null);
  let dir = p;
  try {
    if (!statSync(dir).isDirectory()) dir = dirname(dir);
  } catch {
    return save(null);
  }
  if (dir !== p && gitCache?.has(dir)) return save(gitCache.get(dir));
  const walked = [];
  let hit = null;
  const remoteCache = gitCache ? (gitCache.remoteCache ??= new Map()) : new Map();
  for (; ; dir = dirname(dir)) {
    if (gitCache?.has(dir)) {
      hit = gitCache.get(dir);
      break;
    }
    walked.push(dir);
    if (!IGNORE_GIT_ROOTS.has(dir)) {
      const g = join(dir, ".git");
      if (existsSync(g)) {
        try {
          const st = statSync(g);
          if (st.isFile()) {
            const m = readFileSync(g, "utf8").match(/^gitdir:\s*(.+)$/m);
            if (m) {
              const gd = resolve(dir, m[1].trim());
              const wt = gd.match(/^(.*)[/\\]\.git[/\\]worktrees[/\\]/);
              const displayRoot = wt ? wt[1] : dir;
              let name = resolveGitDirName(displayRoot, gd, remoteCache);
              if (GENERIC_DIR_RE.test(name)) name = manifestNameOf(dir) || name;
              hit = { root: displayRoot, key: commonDirOf(gd), name, gitDir: gd };
              break;
            }
          } else if (st.isDirectory()) {
            hit = { root: dir, key: commonDirOf(g), name: resolveGitDirName(dir, g, remoteCache), gitDir: g };
            break;
          }
        } catch { /* unreadable .git metadata; fall back to dir name */ }
        hit = { root: dir, key: dir, name: basename(dir), gitDir: null };
        break;
      }
    }
    if (dirname(dir) === dir) break;
  }
  for (const w of walked) gitCache?.set(w, hit);
  return save(hit);
}

// The nearest directory at or above cwd that holds .git (skipping root/home/tmp, resolving worktrees/temp clones), else cwd's own name.
// onDisk tells whether cwd still exists, so a session whose folder is gone keeps the project it had without climbing parent repos.
export function projectOf(cwd, gitCache = null, existsCache = null) {
  if (!cwd) return null;
  const onDisk = checkExists(cwd, existsCache);
  if (onDisk) {
    const g = gitRepoOf(cwd, gitCache, existsCache);
    if (g) return { name: g.name, onDisk: true };
  }
  return { name: basename(cwd) || "(no project)", onDisk };
}

function matchSeg(seg, skip, knownRepos, sortedKnown) {
  if (!seg || skip.has(seg)) return null;
  if (knownRepos.has(seg)) return seg;
  for (const k of sortedKnown) {
    if (skip.has(k)) continue;
    if (seg.startsWith(`${k}.`) || seg.startsWith(`${k}-`) || seg.startsWith(`${k}_`)) return k;
  }
  return null;
}

function matchFallbackPath(dir, cwdRepo, knownRepos, sortedKnown) {
  if (!dir) return null;
  const skip = new Set();
  let scanPath = dir;
  if (cwdRepo) {
    for (const seg of cwdRepo.root.split(/[/\\]+/).filter(Boolean)) skip.add(seg);
    skip.add(cwdRepo.name);
    if (dir.startsWith(cwdRepo.root + sep)) scanPath = dir.slice(cwdRepo.root.length + 1);
  }
  const parts = scanPath.split(/[/\\]+/).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const hit = matchSeg(parts[i], skip, knownRepos, sortedKnown);
    if (hit) return hit;
  }
  return null;
}

// The same ordered activity policy evaluates observed repositories and the
// possible saved support. Unknown provenance never establishes a new identity.
function selectActivity(repos, cwdRepo, incomplete) {
  const totalW = repos.reduce((n, x) => n + x.w, 0);
  const totalR = repos.reduce((n, x) => n + x.r, 0);
  const totalScore = totalW + totalR;
  const cwdEntry = cwdRepo ? repos.find((x) => x.name === cwdRepo.name) : null;
  const cwdScore = (cwdEntry?.w ?? 0) + (cwdEntry?.r ?? 0);
  const bestOther = repos.find((x) => (x.unresolved || !GENERIC_DIR_RE.test(x.name)) && (!cwdRepo || x.name !== cwdRepo.name)) ?? null;
  // A real replacement needs a strict majority when saved evidence is missing.
  const majority = (entry, value, total) => value >= 0.5 * total && (!incomplete || entry.unresolved || value > 0.5 * total);
  if (cwdRepo && bestOther) {
    const otherScore = bestOther.w + bestOther.r;
    if (bestOther.w > 0 && bestOther.w > (cwdEntry?.w ?? 0) && majority(bestOther, bestOther.w, totalW)) return bestOther;
    if (totalW === 0 && bestOther.r >= 3 && bestOther.r > (cwdEntry?.r ?? 0) && majority(bestOther, bestOther.r, totalR)) return bestOther;
    if (bestOther.r >= 5 && otherScore >= 2 * cwdScore && majority(bestOther, otherScore, totalScore)) return bestOther;
  }
  if (!cwdRepo && bestOther && (bestOther.w > 0 || bestOther.r >= 2)
    && (!incomplete || (bestOther.w > 0 ? majority(bestOther, bestOther.w, totalW) : totalW === 0 && majority(bestOther, bestOther.r, totalR)))) return bestOther;
  if (incomplete && cwdEntry && ((cwdEntry.w > 0 && cwdEntry.w > 0.5 * totalW)
    || (totalW === 0 && cwdEntry.r >= 3 && cwdEntry.r > 0.5 * totalR))) return cwdEntry;
  return null;
}

function resolveSessionProject(cwd, repoUrl, pathWeights, existingProject, existingId, knownRepos, sortedKnown, gitCache, existsCache, ledger = null) {
  // A first scan needs the same possible historical support as a later scan.
  // This reference is only a fallback name, never proof of repository identity.
  const candidates = new Map();
  const liveResolved = new Map();
  const missingResolved = new Map();
  for (const path of [cwd, ...Object.keys(pathWeights ?? {})]) {
    const repo = gitRepoOf(path, gitCache, existsCache);
    if (!repo) continue;
    const repoKey = repo.key ?? repo.root;
    liveResolved.set(path, repoKey);
    const prev = candidates.get(repoKey);
    if (!prev || repo.name.localeCompare(prev.name) < 0) candidates.set(repoKey, repo);
  }
  const remoteCache = gitCache ? (gitCache.remoteCache ??= new Map()) : new Map();
  const idToKey = new Map();
  for (const [repoKey, repo] of candidates) {
    const id = repo.id === undefined ? (repo.gitDir ? remoteOf(repo.gitDir, remoteCache).id : null) : repo.id;
    if (repo.id === undefined) candidates.set(repoKey, { ...repo, id });
    if (id && !idToKey.has(id)) idToKey.set(id, repoKey);
  }
  const urlRepo = repoFromUrl(repoUrl);
  if (ledger) {
    for (const path of [cwd, ...Object.keys(pathWeights ?? {})]) {
      if (!path || liveResolved.has(path) || checkExists(path, existsCache)) continue;
      let hit = ledgerLookup(path, ledger);
      if (hit === undefined && gitCache) hit = worktreeLookup(path, gitCache, remoteCache, ledger);
      if (!hit) continue;
      if (idToKey.has(hit.id)) {
        missingResolved.set(path, idToKey.get(hit.id));
      } else {
        const prev = candidates.get(hit.key);
        if (!prev || hit.name.localeCompare(prev.name) < 0) candidates.set(hit.key, hit);
        idToKey.set(hit.id, hit.key);
        missingResolved.set(path, hit.key);
      }
    }
  }
  if (cwd && !liveResolved.has(cwd) && !missingResolved.has(cwd) && !checkExists(cwd, existsCache)) {
    const urlId = normalizeRepositoryId(repoUrl);
    if (urlId && urlRepo) {
      let targetKey = idToKey.get(urlId);
      if (!targetKey) {
        targetKey = `url:${urlId}`;
        candidates.set(targetKey, { root: cwd, key: targetKey, name: urlRepo, id: urlId });
        idToKey.set(urlId, targetKey);
      }
      missingResolved.set(cwd, targetKey);
      for (const dir of Object.keys(pathWeights ?? {})) {
        if (!liveResolved.has(dir) && !missingResolved.has(dir) && !checkExists(dir, existsCache)
          && (dir === cwd || dir.startsWith(cwd + sep))) {
          missingResolved.set(dir, targetKey);
        }
      }
    }
  }
  const rootsByName = new Map();
  for (const [repoKey, repo] of candidates) {
    const roots = rootsByName.get(repo.name) ?? new Set();
    roots.add(repoKey); rootsByName.set(repo.name, roots);
  }
  const encoded = new Map();
  for (const [repoKey, repo] of candidates) {
    const key = rootsByName.get(repo.name).size > 1 ? `${repo.name}\u0000${repoKey}` : repo.name;
    encoded.set(key, repo);
  }
  const keyOf = (repo) => {
    if (!repo) return null;
    const repoKey = repo.key ?? repo.root;
    return rootsByName.get(repo.name)?.size > 1 ? `${repo.name}\u0000${repoKey}` : repo.name;
  };
  const lookup = (path) => {
    const key = liveResolved.get(path) ?? missingResolved.get(path);
    if (!key) return null;
    const canon = candidates.get(key);
    return canon ? { ...canon, name: keyOf(canon) } : null;
  };
  const originalSavedName = existingProject;
  // A saved ID distinguishes equal-name roots. Without one, no arbitrary root is selected by the name.
  const savedCandidate = existingId ? [...encoded].find(([, repo]) => repo.id === existingId)?.[0] : null;
  if (existingId && existingProject !== undefined) {
    existingProject = savedCandidate ?? `${existingProject}\u0000saved:${existingId}`;
    if (!savedCandidate) encoded.set(existingProject, { name: originalSavedName, id: existingId, saved: true });
  }
  const finish = (key, selected = false, proof = true) => {
    const repo = encoded.get(key);
    const name = repo?.name ?? key;
    if (existingId && name === originalSavedName && (!selected || !repo)) return { name, id: existingId };
    return { name, id: proof ? repo?.id ?? null : null };
  };
  const launchRaw = projectOf(cwd, gitCache, existsCache);
  const launchRepo = lookup(cwd);
  const launch = launchRaw && { ...launchRaw, name: launchRepo?.name ?? launchRaw.name, onDisk: launchRaw.onDisk || Boolean(launchRepo) };
  const missingName = launch && !launch.onDisk
    ? matchSeg(basename(cwd), new Set(), knownRepos, sortedKnown) ?? launch.name : null;
  const savedReference = existingProject ?? (launch?.onDisk ? launch.name : null) ?? urlRepo ?? missingName;
  const cwdRepo = cwd ? lookup(cwd) : null;
  const byRepo = new Map();
  const missingHeuristics = new Map();
  let unknownW = 0, unknownR = 0;
  for (const [dir, [w, r]] of Object.entries(pathWeights ?? {})) {
    const live = checkExists(dir, existsCache);
    // Live temporary known-name paths are heuristic evidence in every mode.
    // Missing paths nominate no replacement under uncertainty.
    const name = lookup(dir)?.name
      ?? (live && inTmpDir(dir) ? matchFallbackPath(dir, cwdRepo, knownRepos, sortedKnown) : null);
    if (!name) {
      if (!live) {
        unknownW += w; unknownR += r;
        const hint = matchFallbackPath(dir, cwdRepo, knownRepos, sortedKnown);
        if (hint) {
          const cur = missingHeuristics.get(hint) ?? { name: hint, w: 0, r: 0 };
          cur.w += w; cur.r += r;
          missingHeuristics.set(hint, cur);
        }
      }
      continue;
    }
    const cur = byRepo.get(name) ?? { name, w: 0, r: 0 };
    cur.w += w;
    cur.r += r;
    byRepo.set(name, cur);
  }
  const order = (repos) => repos.sort((a, b) => (b.w - a.w) || ((b.w + b.r) - (a.w + a.r))
    || (Number(Boolean(b.unresolved)) - Number(Boolean(a.unresolved))));
  const repos = order([...byRepo.values()]);
  const missingLaunch = Boolean(cwd && !launch?.onDisk);
  const activityCwd = cwdRepo ?? (missingLaunch ? { name: null } : null);
  // Recover a generic launch placeholder after activity selection too: selecting
  // its votes must not bypass URL/meaningful-name recovery.
  const recover = (name, candidates = repos) => {
    if (!cwdRepo || name !== cwdRepo.name || !GENERIC_DIR_RE.test(name)) return name;
    if (urlRepo && !GENERIC_DIR_RE.test(urlRepo)) return urlRepo;
    return candidates.find((x) => !GENERIC_DIR_RE.test(x.name) && x.name !== cwdRepo.name)?.name ?? name;
  };
  const fallback = cwdRepo?.name ?? urlRepo ?? missingName ?? launch?.name ?? null;
  const normal = recover(selectActivity(repos, activityCwd, false)?.name ?? fallback);
  const missing = missingLaunch || unknownW > 0 || unknownR > 0;
  // Preserve historical known-name recovery for missing paths when live
  // evidence supports the reference. These hints cannot defeat uncertainty.
  const complete = new Map([...byRepo].map(([name, entry]) => [name, { ...entry }]));
  for (const [name, hint] of missingHeuristics) {
    const cur = complete.get(name) ?? { name, w: 0, r: 0 };
    cur.w += hint.w; cur.r += hint.r;
    complete.set(name, cur);
  }
  const completeRepos = order([...complete.values()]);
  const completeSelected = selectActivity(completeRepos, activityCwd, false);
  const completeKey = completeSelected?.name ?? cwdRepo?.name;
  const completeResult = recover(completeSelected?.name ?? fallback, completeRepos);
  // An unsaved generic launch placeholder uses ordinary name recovery; an
  // established saved name remains the preservation boundary.
  const reference = existingProject ?? recover(savedReference, completeRepos);
  const observable = normal === reference || (launch?.onDisk && (launch.name === reference || recover(launch.name) === reference))
    || repos.some((x) => recover(x.name) === reference);
  // Known missing-path names can recover a target from a live launch fallback
  // at any scan cadence, but cannot displace an established non-launch target.
  const launchReference = launch?.onDisk && (launch.name === reference || recover(launch.name) === reference);
  const knownNameRecovery = launchReference && missingHeuristics.has(completeResult);
  const provesOverMissing = !missing || (unknownW === 0 && unknownR === 0)
    || selectActivity(order([...repos, { name: "\u0000unknown", w: unknownW, r: unknownR, unresolved: true }]), activityCwd, true)?.name === completeResult;
  if (!missing || knownNameRecovery || (observable && completeResult === reference)) return finish(completeResult, !missing, completeResult === completeKey && provesOverMissing);
  // Unknown provenance enters the same ranking once, as possible reference
  // support. It does not change which live candidates are available.
  const referenceEntry = byRepo.get(reference);
  const uncertain = order([...repos.filter((x) => x.name !== reference), {
    name: reference, w: unknownW + (referenceEntry?.w ?? 0), r: unknownR + (referenceEntry?.r ?? 0), unresolved: true,
  }]);
  const selected = selectActivity(uncertain, activityCwd, true);
  // A concrete replacement must equal the reference-independent complete result.
  // Otherwise stricter thresholds or regrouped missing hints could select a
  // transient winner that loses as soon as its saved name becomes observable.
  const replacement = selected && !selected.unresolved ? recover(selected.name) : null;
  return replacement !== null && replacement === completeResult ? finish(replacement, true, replacement === selected.name) : { name: originalSavedName ?? encoded.get(reference)?.name ?? reference, id: existingId ?? null };
}

// Each session's resolved project, kept in archive/<provider>/projects.json so a database rebuilt after the
// session's folders are gone keeps the names. Returns { provider: { sessionId: project } }.
// A machine's mirrored archive holds that machine's names the same way; they are read, never written.
const projectsPath = (archive, provider) => join(archive, provider, "projects.json");
function readProjects(config, archive = config.archive, ids = false) {
  const out = {};
  for (const provider of Object.keys(config.providers)) {
    try {
      const parsed = JSON.parse(readRegular(ids ? join(archive, provider, "project-ids.json") : projectsPath(archive, provider)) ?? "{}");
      out[provider] = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.fromEntries(Object.entries(parsed).filter(([, name]) => typeof name === "string" && (!ids || validRepositoryId(name)))) : {};
    } catch {
      out[provider] = {};
    }
  }
  return out;
}
// The name a mirror's projects.json gives a session. The file is another machine's: only a string under the session's
// own key counts, so an id such as "constructor" finds nothing.
const mirrorProject = (names, id) => (names && typeof names === "object" && Object.hasOwn(names, id) && typeof names[id] === "string" ? names[id] : null);
const sortedJson = (o) => JSON.stringify(o, Object.keys(o).sort());
function saveProjects(db, config, saved, ids = false) {
  const all = Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, { ...v }]));
  for (const s of db.prepare(`SELECT id, provider, ${ids ? "project_id" : "project"} project FROM sessions WHERE ${ids ? "project_id" : "project"} IS NOT NULL AND source = 'local'`).all()) (all[s.provider] ??= {})[s.id] = s.project;
  for (const [provider, map] of Object.entries(all)) {
    if (!Object.keys(map).length || sortedJson(map) === sortedJson(saved[provider] ?? {})) continue;
    const path = ids ? join(config.archive, provider, "project-ids.json") : projectsPath(config.archive, provider);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, sortedJson(map));
    renameSync(`${path}.tmp`, path);
  }
}

const ledgerPath = (config) => join(config.data, "repo-ledger.json");
const ledgerKey = (p) => {
  if (!p) return "";
  const norm = resolve(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
};
function readLedger(config) {
  const out = Object.create(null);
  try {
    const parsed = JSON.parse(readRegular(ledgerPath(config)) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        const ck = ledgerKey(k);
        if (!ck) continue;
        if (v === null) out[ck] = null;
        else if (v && typeof v === "object" && !Array.isArray(v) && validRepositoryId(v.id) && typeof v.name === "string" && v.name) {
          recordLedger(out, ck, v.id, v.name);
        }
      }
    }
  } catch { /* ignore unreadable ledger */ }
  return out;
}
function recordLedger(ledger, rootPath, id, name) {
  const k = ledgerKey(rootPath);
  if (!k || !id || !name) return;
  if (Object.hasOwn(ledger, k)) {
    if (ledger[k] !== null && ledger[k].id !== id) ledger[k] = null;
  } else {
    ledger[k] = { id, name };
  }
}
const ledgerJson = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));
function saveLedger(config, ledger, prevJson) {
  const next = ledgerJson(ledger);
  if (next === prevJson) return;
  const path = ledgerPath(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, next);
  renameSync(`${path}.tmp`, path);
}
function ledgerLookup(dir, ledger) {
  if (!dir) return undefined;
  for (let cur = resolve(dir); ; cur = dirname(cur)) {
    if (IGNORE_GIT_ROOTS.has(cur)) break;
    const k = ledgerKey(cur);
    if (Object.hasOwn(ledger, k)) {
      const entry = ledger[k];
      return entry ? { root: cur, key: `ledger:${entry.id}`, name: entry.name, id: entry.id } : null;
    }
    if (dirname(cur) === cur) break;
  }
  return undefined;
}
function getWorktreeIndex(gitCache) {
  if (gitCache.worktreeIndex) return gitCache.worktreeIndex;
  const index = new Map();
  const seenCommon = new Set();
  for (const repo of gitCache.values()) {
    if (!repo?.gitDir) continue;
    const common = repo.key ?? commonDirOf(repo.gitDir);
    if (seenCommon.has(common)) continue;
    seenCommon.add(common);
    for (const wtRoot of worktreePathsOf(common)) {
      const k = ledgerKey(wtRoot);
      const prev = index.get(k);
      if (prev === undefined) index.set(k, repo);
      else if (prev !== null && (prev.key ?? commonDirOf(prev.gitDir)) !== common) index.set(k, null);
    }
  }
  gitCache.worktreeIndex = index;
  return index;
}
function worktreeLookup(dir, gitCache, remoteCache, ledger) {
  if (!dir) return null;
  const index = getWorktreeIndex(gitCache);
  for (let cur = resolve(dir); ; cur = dirname(cur)) {
    if (IGNORE_GIT_ROOTS.has(cur)) break;
    const wtRepo = index.get(ledgerKey(cur));
    if (wtRepo) {
      const remote = remoteOf(wtRepo.gitDir, remoteCache);
      if (remote?.id) {
        recordLedger(ledger, cur, remote.id, wtRepo.name);
        recordLedger(ledger, wtRepo.root, remote.id, wtRepo.name);
        return { root: cur, key: `ledger:${remote.id}`, name: wtRepo.name, id: remote.id };
      }
      return null;
    }
    if (dirname(cur) === cur) break;
  }
  return null;
}

export const firstLine = (text) => text.split("\n").find((l) => l.trim())?.trim().slice(0, 80) ?? null;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function expandDirtySessions(db, dirtySessions) {
  const expanded = new Set(dirtySessions);
  const dependents = new Map();
  const addEdge = (prev, next) => {
    if (!prev || !next || prev === next) return;
    let set = dependents.get(prev);
    if (!set) dependents.set(prev, (set = new Set()));
    set.add(next);
  };
  for (const r of db.prepare("SELECT id, carried_from FROM sessions WHERE carried_from IS NOT NULL").all()) {
    addEdge(r.carried_from, r.id);
  }
  for (const r of db.prepare(`SELECT DISTINCT f.session_id id, q.session_id prev_id FROM repeats p
    JOIN requests q ON q.message_id = p.message_id JOIN files f ON f.id = p.file_id AND f.kind = 'main'`).all()) {
    addEdge(r.prev_id, r.id);
  }
  const queue = [...expanded];
  while (queue.length) {
    const cur = queue.pop();
    const nexts = dependents.get(cur);
    if (!nexts) continue;
    for (const n of nexts) {
      if (!expanded.has(n)) {
        expanded.add(n);
        queue.push(n);
      }
    }
  }
  return expanded;
}

// Recomputes ingest-time day/hour buckets on requests when the configured time zone changes (or was unknown).
function rebucketRequests(db, timeZone) {
  const zone = zoner(timeZone);
  const select = db.prepare("SELECT rowid, ts, day, hour FROM requests WHERE ts IS NOT NULL");
  const update = db.prepare("UPDATE requests SET day = ?, hour = ? WHERE rowid = ?");
  const putMeta = db.prepare("INSERT INTO meta(key, value) VALUES ('bucket_tz', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  let changed = 0;
  db.exec("BEGIN");
  try {
    for (const r of select.all()) {
      const { day, hour } = zone(r.ts);
      if (day !== r.day || hour !== r.hour) {
        update.run(day, hour, r.rowid);
        changed++;
      }
    }
    putMeta.run(timeZone);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return changed;
}

// Reads the database file once in order, so that the lookups after it find their pages in the system's cache. Deriving
// every session looks up all requests, a random read each: minutes on a slow disk against seconds in order.
// In a process of its own: closing any descriptor of the file here would drop the locks SQLite holds on it for this whole
// process, and another program could then delete the WAL in use. A read that fails costs only time.
// ponytail: skipped for a file over half of the memory; a covering index would serve that case.
const READ_THROUGH = `const fs = require("node:fs"), fd = fs.openSync(process.argv[1], "r"), buf = Buffer.allocUnsafe(8 << 20);
while (fs.readSync(fd, buf, 0, buf.length, null) > 0);`;
export function warmCache(path) {
  if (statSync(path).size > totalmem() / 2) return;
  spawnSync(process.execPath, ["-e", READ_THROUGH, path], { stdio: "ignore", timeout: 60_000, windowsHide: true });
}

export function derive(db, config, { dirtySessions = null, full = false, failedSources = new Set() } = {}) {
  const pricesText = existsSync(config.prices) ? readFileSync(config.prices, "utf8") : "";
  const savedProjects = readProjects(config);
  const savedIds = readProjects(config, config.archive, true);
  const remoteIds = new Map(remoteArchives(config).filter((r) => r.root && !failedSources.has(r.machine)).map((r) => [r.machine, readProjects(config, r.root, true)]));
  const remoteProjects = new Map(remoteArchives(config).filter((r) => r.root && !failedSources.has(r.machine)).map((r) => [r.machine, readProjects(config, r.root)]));
  const hashSidecars = (entries) => sha256(JSON.stringify(
    entries.map(([source, providers]) => [source, Object.entries(providers).sort(([a], [b]) => a.localeCompare(b))
      .map(([provider, names]) => [provider, sortedJson(names)])]),
  ));
  const localProjectsHash = () => hashSidecars([["local-ids", savedIds], ["local", savedProjects]]);
  const mirrorProjectsHash = () => hashSidecars([
    ...[...remoteIds].sort(([a], [b]) => a.localeCompare(b)).map(([source, ids]) => [`${source}-ids`, ids]),
    ...[...remoteProjects].sort(([a], [b]) => a.localeCompare(b)),
  ]);
  const tz = config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const deriveKey = sha256(`${config.timeZone}\n${pricesText}`);
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const putMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const rebucketed = getMeta.get("bucket_tz")?.value !== tz ? rebucketRequests(db, tz) : 0;
  const prevKey = getMeta.get("derive_key")?.value;
  const localHash = localProjectsHash();
  const mirrorHash = mirrorProjectsHash();
  const forceFull = full || dirtySessions === null || prevKey !== deriveKey || getMeta.get("projects_hash")?.value !== localHash || rebucketed > 0;
  const mirrorChanged = getMeta.get("mirror_projects_hash")?.value !== mirrorHash;
  if (!forceFull && dirtySessions.size === 0 && !mirrorChanged) return;

  const expandedDirty = forceFull ? null : (dirtySessions.size ? expandDirtySessions(db, dirtySessions) : new Set());
  const gitCache = new Map();
  const existsCache = new Map();

  // One main file per session: when several sources hold the session, the copy COPY_ORDER names. The session starts
  // and ends with the first and last own record of any copy, as each record is counted for the copy read first.
  const files = db.prepare(`SELECT * FROM (SELECT id, source, root, provider, session_id, path, cwd,
      MIN(own_first) OVER (PARTITION BY session_id) first_ts, MAX(own_last) OVER (PARTITION BY session_id) last_ts,
      ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ${COPY_ORDER}) nth FROM files WHERE kind = 'main')
    WHERE nth = 1 ORDER BY id`).all();
  const existing = new Map(Object.values(savedProjects).flatMap((m) => Object.entries(m)));
  for (const s of db.prepare("SELECT id, project FROM sessions WHERE project IS NOT NULL").all()) existing.set(s.id, s.project);
  const existingIds = new Map(Object.values(savedIds).flatMap((m) => Object.entries(m)));
  for (const s of db.prepare("SELECT id, project_id FROM sessions WHERE project_id IS NOT NULL").all()) existingIds.set(s.id, s.project_id);
  const titles = db.prepare("SELECT kind, title FROM titles WHERE file_id = ? ORDER BY line DESC");
  const firstOwner = db.prepare("SELECT text FROM owner_messages WHERE session_id = ? AND kind = 'typed' ORDER BY ts, line LIMIT 1");
  // For a session with an SDK prompt and no name in its standing copy: a name another copy holds, else the first such prompt.
  const otherTitle = db.prepare(`SELECT t.kind, t.title FROM files f JOIN titles t ON t.file_id = f.id
    WHERE f.session_id = ? AND f.kind = 'main'
      AND EXISTS (SELECT 1 FROM files p JOIN titles s ON s.file_id = p.id WHERE p.session_id = f.session_id AND p.kind = 'main' AND s.kind = 'sdk')
    ORDER BY CASE t.kind WHEN 'custom' THEN 0 WHEN 'ai' THEN 1 ELSE 2 END, t.ts_ms IS NULL, t.ts_ms, ${COPY_ORDER}, t.line DESC LIMIT 1`);
  // The host's latest cost record of a session: the one furthest into any copy of its transcript.
  const lastCost = db.prepare(`SELECT c.* FROM cost_states c JOIN files f ON f.id = c.file_id AND f.kind = 'main'
    WHERE f.session_id = ? ORDER BY c.line DESC, ${COPY_ORDER} LIMIT 1`);
  const mirrorResolved = (f) => ({
    name: mirrorProject(remoteProjects.get(f.source)?.[f.provider], f.session_id) ?? (f.cwd ? basename(f.cwd) || "(no project)" : null),
    id: mirrorProject(remoteIds.get(f.source)?.[f.provider], f.session_id),
  });
  const metaDirty = new Set();
  if (!forceFull && mirrorChanged) {
    const storedMirror = new Map(db.prepare("SELECT id, project, project_id FROM sessions WHERE source <> 'local'").all().map((r) => [r.id, r]));
    for (const f of files) {
      if (f.source === "local" || failedSources.has(f.source)) continue;
      const next = mirrorResolved(f);
      const prev = storedMirror.get(f.session_id);
      if (!prev || prev.project !== next.name || prev.project_id !== next.id) metaDirty.add(f.session_id);
    }
  }
  const needLocalDerive = forceFull || expandedDirty.size > 0;
  // Shared context: discovering known repository names performs one stat/directory walk over history
  // (without reading .git/config for non-temp, non-generic repos). Skipped on mirror-metadata-only refreshes.
  const knownRepos = new Set();
  if (needLocalDerive) {
    for (const f of files) {
      const g = f.cwd && f.source === "local" ? gitRepoOf(f.cwd, gitCache, existsCache) : null;
      if (g && validRepoName(g.name)) knownRepos.add(g.name);
    }
  }
  // A session sums what its transcript and its subagents' hold. Each of them counts from one source and root: the one whose
  // copy COPY_ORDER names.
  const metaRows = db.prepare(`SELECT f.session_id, f.source, f.kind, f.source || '/' || f.root held_by,
      FIRST_VALUE(f.source || '/' || f.root) OVER (PARTITION BY f.provider, coalesce(f.agent_id, f.session_id) ORDER BY ${COPY_ORDER}) counted_from,
      m.api_ms, m.tool_ms, m.lines_added, m.lines_removed, m.repo_url, m.target_paths, m.parser_state
    FROM file_meta m JOIN files f ON f.id = m.file_id ORDER BY m.file_id`).all();
  const sessionMeta = new Map();
  for (const r of metaRows) {
    if (r.held_by !== r.counted_from) continue;
    let cur = sessionMeta.get(r.session_id);
    if (!cur) {
      cur = { api_ms: null, tool_ms: null, lines_added: null, lines_removed: null, repo_url: null, pathWeights: {}, ambiguousPushIds: null };
      sessionMeta.set(r.session_id, cur);
    }
    if (r.api_ms !== null) cur.api_ms = (cur.api_ms ?? 0) + r.api_ms;
    if (r.tool_ms !== null) cur.tool_ms = (cur.tool_ms ?? 0) + r.tool_ms;
    if (r.lines_added !== null) cur.lines_added = (cur.lines_added ?? 0) + r.lines_added;
    if (r.lines_removed !== null) cur.lines_removed = (cur.lines_removed ?? 0) + r.lines_removed;
    if (r.repo_url) {
      if (r.kind === "main" || !cur.repo_url) cur.repo_url = r.repo_url;
      if (needLocalDerive) {
        const u = repoFromUrl(r.repo_url);
        if (validRepoName(u)) knownRepos.add(u);
      }
    }
    if (r.parser_state) {
      try {
        const ps = JSON.parse(r.parser_state);
        const pushes = Array.isArray(ps?.pushIds) ? ps.pushIds : [];
        const prs = Array.isArray(ps?.prIds) ? ps.prIds : [];
        const amb = pushes.length > 1 ? pushes : (pushes.length === 0 && prs.length > 1 ? prs : []);
        if (amb.length) {
          cur.ambiguousPushIds ??= new Set();
          for (const id of amb) if (typeof id === "string") cur.ambiguousPushIds.add(id);
        }
      } catch { /* ignore malformed parser_state */ }
    }
    if (r.target_paths) {
      try {
        for (const [dir, pair] of Object.entries(JSON.parse(r.target_paths))) {
          if (!Array.isArray(pair)) continue;
          const prev = cur.pathWeights[dir] ?? (cur.pathWeights[dir] = [0, 0]);
          prev[0] += Number(pair[0]) || 0;
          prev[1] += Number(pair[1]) || 0;
          if (needLocalDerive) {
            const g = r.source === "local" ? gitRepoOf(dir, gitCache, existsCache) : null;
            if (g && validRepoName(g.name)) knownRepos.add(g.name);
          }
        }
      } catch { /* ignore malformed json */ }
    }
  }
  const sortedKnown = [...knownRepos].sort((a, b) => b.length - a.length);
  const knownReposHash = needLocalDerive ? sha256(sortedKnown.join("\n")) : getMeta.get("known_repos_hash")?.value;
  const prevReposHash = getMeta.get("known_repos_hash")?.value;
  const deriveAll = forceFull || (needLocalDerive && knownReposHash !== prevReposHash);
  if (deriveAll && !full) warmCache(config.database); // a new database (`full`) was just written, so it is cached
  const targetFiles = deriveAll ? files : files.filter((f) => expandedDirty.has(f.session_id) || metaDirty.has(f.session_id));
  const ledger = readLedger(config);
  const ledgerBefore = ledgerJson(ledger);
  const wtCache = new Map();
  const recordRepoInLedger = (repo, remote) => {
    if (!remote?.id) return;
    recordLedger(ledger, repo.root, remote.id, repo.name);
    if (!wtCache.has(remote.common)) wtCache.set(remote.common, worktreePathsOf(remote.common));
    for (const wtRoot of wtCache.get(remote.common)) recordLedger(ledger, wtRoot, remote.id, repo.name);
  };
  if (deriveAll) {
    const remoteCache = gitCache.remoteCache ??= new Map();
    const seenKeys = new Set();
    for (const repo of gitCache.values()) {
      if (!repo?.gitDir || seenKeys.has(repo.key ?? repo.root)) continue;
      seenKeys.add(repo.key ?? repo.root);
      recordRepoInLedger(repo, remoteOf(repo.gitDir, remoteCache));
    }
  }

  // The session this file continues or forks: of the sessions owning the requests it repeats, the latest to start.
  // CROSS JOIN keeps the order from the file's few repeats; left to the planner it scanned every file and request per file.
  const predecessor = db.prepare(`SELECT f.session_id id FROM repeats p CROSS JOIN requests q ON q.message_id = p.message_id
    CROSS JOIN files f ON f.kind = 'main' AND f.session_id = q.session_id
    WHERE p.file_id = ? AND q.session_id <> ? GROUP BY f.session_id ORDER BY MIN(f.own_first) DESC LIMIT 1`);
  const requestsOf = db.prepare("SELECT model, day, input, output, cache_read, cache_write, cache_write_1h FROM requests WHERE session_id = ?");
  const prices = readPrices(config).rows;
  const zone = zoner(config.timeZone);
  const upsert = db.prepare(`INSERT INTO sessions(id, source, root, provider, slug, cwd, project, project_id, title, sdk_title, first_ts, last_ts, cost, cost_incomplete, cost_estimated, price_check,
      api_ms, tool_ms, lines_added, lines_removed, carried_from, model_cost, model_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET source = excluded.source, root = excluded.root, provider = excluded.provider, slug = excluded.slug, cwd = excluded.cwd, project = excluded.project, project_id = excluded.project_id, title = excluded.title, sdk_title = excluded.sdk_title,
      first_ts = excluded.first_ts, last_ts = excluded.last_ts, cost = excluded.cost, cost_incomplete = excluded.cost_incomplete,
      cost_estimated = excluded.cost_estimated, price_check = excluded.price_check,
      api_ms = excluded.api_ms, tool_ms = excluded.tool_ms, lines_added = excluded.lines_added, lines_removed = excluded.lines_removed,
      carried_from = excluded.carried_from, model_cost = excluded.model_cost, model_tokens = excluded.model_tokens`);

  const raw = new Map();
  const rawOf = (sessionId) => {
    if (raw.has(sessionId)) return raw.get(sessionId);
    const c = lastCost.get(sessionId);
    const val = c ? { ...c, models: JSON.parse(c.model_usage) } : null;
    raw.set(sessionId, val);
    return val;
  };

  db.exec("BEGIN");
  try {
    for (const f of targetFiles) {
      const ms = sessionMeta.get(f.session_id);
      // A session of another machine keeps the project that machine resolved, else its folder's name: its paths are not this disk's.
      const prevId = existingIds.get(f.session_id);
      const invalidated = Boolean(prevId && !ms?.repo_url && ms?.ambiguousPushIds?.has(prevId));
      const resolved = failedSources.has(f.source) ? { name: existing.get(f.session_id) ?? null, id: prevId ?? null }
        : f.source !== "local" ? mirrorResolved(f)
        : resolveSessionProject(f.cwd, ms?.repo_url ?? null, ms?.pathWeights ?? null, invalidated ? undefined : existing.get(f.session_id), invalidated ? undefined : prevId, knownRepos, sortedKnown, gitCache, existsCache, ledger);
      const project = resolved.name;

      const t = titles.all(f.id);
      const named = t.find((x) => x.kind === "custom")?.title ?? t.find((x) => x.kind === "ai")?.title ?? (firstOwner.get(f.session_id)?.text ? firstLine(firstOwner.get(f.session_id).text) : null);
      // An SDK prompt is marked, as the owner did not type it.
      const other = named === null ? otherTitle.get(f.session_id) : undefined;
      const title = named ?? other?.title ?? null;

      const c = rawOf(f.session_id);
      let cost = null;
      let models = null;
      let tokens = null;
      let estimated = null;
      let check = null;
      let api = c?.api_ms ?? ms?.api_ms ?? null;
      let tool = c?.tool_ms ?? ms?.tool_ms ?? null;
      let added = c?.lines_added ?? ms?.lines_added ?? null;
      let removed = c?.lines_removed ?? ms?.lines_removed ?? null;
      let carriedFrom = null;
      let prev = null;
      if (c) {
        models = { ...c.models };
        // A host record that started with the earlier session's record is cumulative and holds all of it;
        // a fork or a resume in a new process starts its own record shortly before its first own line.
        const earlier = predecessor.get(f.id, f.session_id);
        prev = earlier ? rawOf(earlier.id) : null;
        if (prev && c.start_ms !== null && prev.start_ms !== null && c.start_ms <= prev.start_ms + 1000) {
          carriedFrom = earlier.id;
          const less = (v, w) => (v === null ? null : Math.max(0, v - (w ?? 0)));
          for (const [m, u] of Object.entries(models)) {
            const was = prev.models[m] ?? {};
            models[m] = { ...u, ...Object.fromEntries(["cost", "input", "output", "read", "write", "w5", "w1", "web"].map((k) => [k, less(u[k], was[k])])) };
          }
          api = less(api, prev.api_ms);
          tool = less(tool, prev.tool_ms);
          added = less(added, prev.lines_added);
          removed = less(removed, prev.lines_removed);
        }
        // Each model's figure against the price table, for a record the host marked complete.
        const day = f.first_ts ? zone(f.first_ts).day : null;
        if (!c.incomplete && day) {
          check = {};
          for (const [m, u] of Object.entries(models)) {
            if (!u.cost) continue;
            const row = priceAt(prices, m, day);
            if (u.web) check[m] = { day, skipped: "web search" };
            else if (!row) check[m] = { day, skipped: "no price" };
            else check[m] = { day, host: u.cost, ...usageCost(row.p, u), miss: missOf(u.cost, usageCost(row.p, u)) };
          }
        }
        const known = Object.values(models).map((u) => u.cost).filter((v) => v !== null);
        if (known.length) cost = known.reduce((a, b) => a + b, 0);
        // The tokens the host priced per model, to split a cost the transcript holds no request for.
        tokens = Object.fromEntries(Object.entries(models).map(([m, u]) => [m, { input: u.input, output: u.output, read: u.read, write: u.write, w5: u.w5, w1: u.w1, split: u.split, web: u.web }]));
        models = Object.fromEntries(Object.entries(models).map(([m, u]) => [m, u.cost]));
        if (!known.length && c.cost !== null) {
          cost = carriedFrom ? Math.max(0, c.cost - (prev.cost ?? 0)) : c.cost;
          models = { unknown: cost };
        }
      } else {
        // No host record: the requests priced on their day, marked as estimated; unknown if a model has no price.
        const reqs = requestsOf.all(f.session_id);
        const rows = reqs.map((r) => [r, priceAt(prices, r.model, r.day)]);
        if (reqs.length && rows.every(([, row]) => row)) {
          models = {};
          for (const [r, row] of rows) models[r.model] = (models[r.model] ?? 0) + requestCost(row.p, r);
          cost = Object.values(models).reduce((a, b) => a + b, 0);
          estimated = 1;
        }
      }
      upsert.run(f.session_id, f.source, f.root, f.provider, f.path.split(sep)[0], f.cwd, project, resolved.id, title, other?.kind === "sdk" ? 1 : 0, f.first_ts, f.last_ts, cost,
        c ? (c.incomplete ? 1 : 0) : null, estimated, check ? JSON.stringify(check) : null, api, tool, added, removed, carriedFrom, models ? JSON.stringify(models) : null, tokens ? JSON.stringify(tokens) : null);
    }
    putMeta.run("derive_key", deriveKey);
    putMeta.run("known_repos_hash", knownReposHash);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (needLocalDerive) markRebuilds(db, prices, forceFull ? null : expandedDirty);
  if (needLocalDerive && gitCache.remoteCache) {
    const seenKeys = new Set();
    for (const repo of gitCache.values()) {
      if (!repo?.gitDir || !gitCache.remoteCache.has(repo.gitDir)) continue;
      const k = repo.key ?? repo.root;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      recordRepoInLedger(repo, remoteOf(repo.gitDir, gitCache.remoteCache));
    }
  }
  saveLedger(config, ledger, ledgerBefore);
  saveProjects(db, config, savedProjects);
  saveProjects(db, config, savedIds, true);
  Object.assign(savedIds, readProjects(config, config.archive, true));
  // Include names just saved by this derive, so an unchanged scan stays a no-op.
  Object.assign(savedProjects, readProjects(config));
  putMeta.run("projects_hash", localProjectsHash());
  putMeta.run("mirror_projects_hash", mirrorHash);
}
