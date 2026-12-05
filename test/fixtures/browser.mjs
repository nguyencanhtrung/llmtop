// Shared launcher for rendered checks and README screenshots. The fixture server uses
// its own data and an OS-assigned port, and Chrome uses a disposable profile.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../../src/config.mjs";
import { scan } from "../../src/scan.mjs";
import { serve } from "../../src/serve.mjs";

export async function until(what, read, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let error;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (err) {
      error = err;
    }
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${what}${error ? `: ${error.message}` : ""}`);
}

export async function withFixtureServer(seed, run) {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-fixture-"));
  let server;
  try {
    await seed(dir);
    const configPath = join(dir, "llmtop.config.json");
    if (!existsSync(configPath)) throw new Error("Browser fixture did not write llmtop.config.json");
    const config = loadConfig(configPath, {});
    const result = await scan(config);
    if (result.prices.errors.length) throw new Error(result.prices.errors.join("\n"));
    server = await serve(config, { port: 0 });
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    if (server) {
      const closing = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closing;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const CHROMES = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"];

export async function withChrome(run) {
  const executable = process.env.CHROME || CHROMES.find(existsSync);
  if (!executable) throw new Error("Install Google Chrome or Chromium, or point CHROME at its executable");
  const profile = mkdtempSync(join(tmpdir(), "llmtop-chrome-"));
  const args = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--lang=en-GB",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"];
  if (process.env.CHROME_NO_SANDBOX === "1") args.unshift("--no-sandbox");
  const env = { ...process.env, XDG_CONFIG_HOME: join(profile, "config"), XDG_CACHE_HOME: join(profile, "cache") };
  const browser = spawn(executable, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "", failure, socket;
  browser.stderr.setEncoding("utf8");
  browser.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  browser.on("error", (err) => { failure = err; });
  const closed = new Promise((resolve) => browser.once("close", resolve));
  const pending = new Map();
  let id = 0;
  const disconnect = () => {
    for (const { reject } of pending.values()) reject(new Error("Chrome DevTools disconnected"));
    pending.clear();
  };
  try {
    const port = await until("Chrome DevTools", () => {
      if (failure || browser.exitCode !== null || browser.signalCode) return "failed";
      try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; }
      catch (err) { if (err.code !== "ENOENT") throw err; }
    });
    if (port === "failed") throw new Error(`Chrome failed to start: ${failure?.message ?? stderr.trim()}`);
    const page = await until("the Chrome page", async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      return (await res.json()).find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    });
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening Chrome DevTools")), 5000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Could not connect to Chrome DevTools")); }, { once: true });
    });
    socket.addEventListener("close", disconnect);
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`Chrome DevTools timed out on ${method}`));
      }, 5000);
      pending.set(callId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      socket.send(JSON.stringify({ id: callId, method, params }));
    });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    await send("Page.enable");
    await run({ send, evaluate });
  } finally {
    socket?.close();
    disconnect();
    browser.kill();
    const timeout = new AbortController();
    const exited = await Promise.race([closed.then(() => true), sleep(2000, false, { signal: timeout.signal })]);
    timeout.abort();
    if (!exited) {
      browser.kill("SIGKILL");
      await closed;
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
