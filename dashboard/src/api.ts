// The page's requests to the local server. Every one carries x-llmtop: the server answers a POST only with it, which
// keeps other web sites from sending one (see foreign in src/api.mjs). An embedding app calls its own routes through this.
// The server's version header, as first seen. A later answer with another value means the server was upgraded under this
// page: "llmtop:version" is dispatched on window then. An answer without the header (an embedding app's server) never does.
let firstVersion: string | null = null;

// A non-2xx answer: message "<status> <error>" as before; code is the body's machine-readable code, when it has one.
export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) { super(message); this.status = status; this.code = code; }
}

export async function getJson<R>(url: string, init?: RequestInit): Promise<R> {
  const headers = new Headers(init?.headers);
  headers.set("x-llmtop", "1");
  const r = await fetch(url, { ...init, headers });
  const version = r.headers.get("x-llmtop-version");
  if (version) {
    firstVersion ??= version;
    if (version !== firstVersion) dispatchEvent(new Event("llmtop:version"));
  }
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    throw new ApiError(`${r.status}${typeof body?.error === "string" ? " " + body.error : ""}`, r.status, typeof body?.code === "string" ? body.code : undefined);
  }
  return r.json();
}
