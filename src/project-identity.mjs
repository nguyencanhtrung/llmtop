// Credential-free repository identity. No subprocesses, includes or network lookups.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
    path = path.replace(/\/+$/, "").replace(/\.git$/, "");
    if (!path || path.startsWith("/") || path.split("/").some((p) => !p || p === "." || p === "..") || /[\\%?#@:\x80-\uffff]/.test(path) || path.startsWith("~")) return null;
    const id = `git:${host}${port ? `:${port}` : ""}/${path}`;
    return id.length <= 2048 ? id : null;
  } catch { return null; }
}

export const validRepositoryId = (id) => typeof id === "string" && id.startsWith("git:")
  && (normalizeRepositoryId(`https://${id.slice(4)}`) === id || normalizeRepositoryId(`ssh://${id.slice(4)}`) === id);
export const fallbackProjectId = (source, name) => !name || name === "(no project)" ? "none:" : `unknown:${encodeURIComponent(source)}:${encodeURIComponent(name)}`;

export function remoteOf(gitDir, cache = new Map()) {
  if (cache.has(gitDir)) return cache.get(gitDir);
  let result = { id: null, url: null };
  // Cache failures too. commondir is relative to the per-worktree gitdir.
  cache.set(gitDir, result);
  try {
    let common = gitDir;
    try {
      const rawCommon = readFileSync(join(gitDir, "commondir"), "utf8").trim();
      if (rawCommon) common = resolve(gitDir, rawCommon);
    } catch {
      const wt = gitDir.match(/^(.*[/\\]\.git)[/\\]worktrees[/\\][^/\\]+$/);
      if (wt) common = wt[1];
    }
    const configKey = `config:${join(common, "config")}`;
    if (cache.has(configKey)) { result = cache.get(configKey); cache.set(gitDir, result); return result; }
    cache.set(configKey, result);
    const text = readFileSync(join(common, "config"), "utf8");
    const remotes = [];
    let section = null;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) {
        const m = line.match(/^\s*\[remote\s+"([^"\\]+)"\]\s*(?:[#;].*)?$/i);
        section = m ? { name: m[1], urls: [] } : null;
        if (section) remotes.push(section);
      } else if (section) {
        const m = line.match(/^\s*url\s*=\s*(.*?)\s*$/i);
        if (m) section.urls.push(m[1].replace(/^"(.*)"$/, "$1"));
      }
    }
    for (const remote of [...remotes.filter((r) => r.name === "origin"), ...remotes.filter((r) => r.name !== "origin")]) {
      if (remote.urls.length === 0) continue;
      // Multiple fetch URLs are ambiguous; do not guess a canonical repository.
      if (remote.urls.length > 1) {
        result = { id: null, url: null };
        break;
      }
      result = { id: normalizeRepositoryId(remote.urls[0]), url: remote.urls[0] };
      break;
    }
    cache.set(configKey, result);
  } catch { /* unreadable/missing config stays unknown */ }
  cache.set(gitDir, result);
  return result;
}
