// Credential-free repository identity. No subprocesses, includes or network lookups.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const isCanonicalHost = (host) => host === "localhost"
  || /^\[[0-9a-f:]+\]$/i.test(host)
  || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)
  || (!host.startsWith(".") && !host.endsWith(".") && !host.includes("..") && /\.[a-z]{2,63}$/i.test(host));

export function normalizeRepositoryId(raw) {
  if (typeof raw !== "string" || raw.length > 4096 || /[\x00-\x20\x7f]/.test(raw) || /(?:^|\/)(?:\.|\.\.|%2e(?:%2e)?)(?:\/|[?#]|$)/i.test(raw)) return null;
  let host, port = "", path;
  try {
    if (/^(?:https|ssh):\/\//i.test(raw)) {
      const u = new URL(raw);
      if (!["https:", "ssh:"].includes(u.protocol) || !u.hostname || u.hostname.includes("%")) return null;
      host = u.hostname.toLowerCase();
      port = u.port;
      if ((u.protocol === "ssh:" && port === "22") || (u.protocol === "https:" && port === "443")) port = "";
      path = u.pathname.slice(1);
    } else {
      const m = raw.match(/^(?:[^@/:]+@)?([a-zA-Z0-9.-]+):([^?#]+)(?:[?#].*)?$/);
      if (!m) return null;
      [, host, path] = m;
      host = host.toLowerCase();
    }
    if (!isCanonicalHost(host)) return null;
    path = path.replace(/\/+$/, "").replace(/\.git$/, "");
    if (!path || path.startsWith("/") || path.split("/").some((p) => !p || p === "." || p === "..") || /[\\%?#@:\x80-\uffff]/.test(path) || path.startsWith("~")) return null;
    const id = `git:${host}${port ? `:${port}` : ""}/${path}`;
    return id.length <= 2048 ? id : null;
  } catch { return null; }
}

export const validRepositoryId = (id) => typeof id === "string" && id.startsWith("git:")
  && (normalizeRepositoryId(`https://${id.slice(4)}`) === id || normalizeRepositoryId(`ssh://${id.slice(4)}`) === id);
export const fallbackProjectId = (source, name) => !name || name === "(no project)" ? "none:" : `unknown:${encodeURIComponent(source)}:${encodeURIComponent(name)}`;

const hasDecodedCredentials = (s) => /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(s) || /^[^/@]+:[^/@]*@/.test(s);

export function validProjectId(id) {
  if (typeof id !== "string" || id.includes("*")) return false;
  if (validRepositoryId(id)) return true;
  if (id.length > 2048 || /[\x00-\x1f\x7f]/.test(id)) return false;
  const parts = id.split(":");
  if (parts.length !== 3 || parts[0] !== "unknown" || !parts[1] || !parts[2]) return false;
  try {
    const src = decodeURIComponent(parts[1]);
    const name = decodeURIComponent(parts[2]);
    return Boolean(src && name && name !== "(no project)" && !/[\x00-\x1f\x7f]/.test(src) && !/[\x00-\x1f\x7f]/.test(name)
      && !hasDecodedCredentials(src) && !hasDecodedCredentials(name) && fallbackProjectId(src, name) === id);
  } catch {
    return false;
  }
}

export function commonDirOf(gitDir) {
  try {
    const rawCommon = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (rawCommon) return resolve(gitDir, rawCommon);
  } catch {
    const wt = gitDir.match(/^(.*[/\\]\.git)[/\\]worktrees[/\\][^/\\]+$/);
    if (wt) return wt[1];
  }
  return gitDir;
}

export function remoteOf(gitDir, cache = new Map()) {
  if (cache.has(gitDir)) return cache.get(gitDir);
  const common = commonDirOf(gitDir);
  let result = { id: null, url: null, common };
  // Cache failures too. commondir is relative to the per-worktree gitdir.
  cache.set(gitDir, result);
  try {
    const configKey = `config:${join(common, "config")}`;
    if (cache.has(configKey)) { result = cache.get(configKey); cache.set(gitDir, result); return result; }
    cache.set(configKey, result);
    const text = readFileSync(join(common, "config"), "utf8");
    const remoteMap = new Map();
    const insteadOfPrefixes = [];
    let section = null;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) {
        const rm = line.match(/^\s*\[remote\s+"([^"\\]+)"\]\s*(?:[#;].*)?$/i);
        const um = line.match(/^\s*\[url\s+"([^"]+)"\]\s*(?:[#;].*)?$/i);
        if (rm) {
          let urls = remoteMap.get(rm[1]);
          if (!urls) remoteMap.set(rm[1], (urls = []));
          section = { kind: "remote", urls };
        } else if (um) {
          section = { kind: "url" };
        } else {
          section = null;
        }
      } else if (section?.kind === "remote") {
        const m = line.match(/^\s*url\s*=\s*(.*?)\s*$/i);
        if (m) section.urls.push(m[1].replace(/^"(.*)"$/, "$1"));
      } else if (section?.kind === "url") {
        const m = line.match(/^\s*(?:push)?insteadOf\s*=\s*(.*?)\s*$/i);
        if (m) {
          const prefix = m[1].replace(/^"(.*)"$/, "$1");
          if (prefix) insteadOfPrefixes.push(prefix);
        }
      }
    }
    const originUrls = remoteMap.get("origin") ?? [];
    let chosenUrl = null;
    if (originUrls.length > 0) {
      if (originUrls.length === 1) chosenUrl = originUrls[0];
    } else {
      const others = [...remoteMap.entries()].filter(([name, urls]) => name !== "origin" && urls.length > 0);
      if (others.length === 1 && others[0][1].length === 1) chosenUrl = others[0][1][0];
    }
    if (chosenUrl) {
      const rewritten = insteadOfPrefixes.some((p) => chosenUrl.startsWith(p));
      result = { id: rewritten ? null : normalizeRepositoryId(chosenUrl), url: chosenUrl, common };
    }
    cache.set(configKey, result);
  } catch { /* unreadable/missing config stays unknown */ }
  cache.set(gitDir, result);
  return result;
}

export function worktreePathsOf(commonGitDir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(join(commonGitDir, "worktrees"), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const gitdir = readFileSync(join(commonGitDir, "worktrees", e.name, "gitdir"), "utf8").trim();
      const root = gitdir.replace(/[/\\]\.git$/, "");
      if (root && root !== gitdir) out.push(root);
    } catch { /* ignore unreadable/missing worktree gitdir */ }
  }
  return out;
}

export function extractPushRepoUrls(text) {
  if (typeof text !== "string" || !text) return { push: [], pr: [] };
  const push = new Set();
  for (const m of text.matchAll(/^To\s+(\S+)\s*$/gm)) {
    const id = normalizeRepositoryId(m[1]);
    if (id) push.add(id);
  }
  const pr = new Set();
  for (const m of text.matchAll(/https:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?=\/(?:pull|merge_requests)\/\d+|\/-\/merge_requests\/\d+)/g)) {
    const id = normalizeRepositoryId(m[0]);
    if (id) pr.add(id);
  }
  return { push: [...push], pr: [...pr] };
}
