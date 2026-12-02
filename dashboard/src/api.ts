// The page's requests to the local server. Every one carries x-llmtop: the server answers a POST only with it, which
// keeps other web sites from sending one (see foreign in src/api.mjs). An embedding app calls its own routes through this.
export async function getJson<R>(url: string, init?: RequestInit): Promise<R> {
  const headers = new Headers(init?.headers);
  headers.set("x-llmtop", "1");
  const r = await fetch(url, { ...init, headers });
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    throw new Error(`${r.status}${typeof body?.error === "string" ? " " + body.error : ""}`);
  }
  return r.json();
}
