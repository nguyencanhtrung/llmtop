// `make screenshots`: the README images, light and dark, from the `make demo` data. It serves the demo on its own port,
// drives headless Google Chrome through the DevTools protocol, crops each image to the cards it shows with a fixed
// margin, writes docs/assets/<name>-<theme>.png and stops. CHROME points at another Chrome or Chromium binary.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { until, withChrome, withFixtureServer } from "./browser.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WIDTH = 1440, HEIGHT = 900, SCALE = 2, MARGIN = 14;

// Each image: the page, and the card it shows by its heading; whole: the heading's row of cards; height: a cap in CSS
// pixels with the margin included. No heading: the whole window. cardContent fits a crop to the named element.
const SHOTS = [
  { name: "overview", path: "/?range=30" },
  { name: "top-projects-console", path: "/?range=30", heading: "Top projects", cardContent: ".console-project-rank" },
  { name: "top-projects-donut", path: "/?range=30", heading: "Top projects", cardContent: ".console-project-rank", style: "donut" },
  { name: "cache", path: "/activity?range=30", heading: "Cache rebuilt", whole: true },
  { name: "context", path: "/context?range=30", heading: "Compacting at other points" },
  { name: "treemap", path: "/projects?range=30", heading: "Each project's share" },
  { name: "models", path: "/subagents?range=30", heading: "Main thread and subagents", whole: true },
  { name: "sessions", path: "/sessions?range=30&sort=cost", heading: "Sessions", height: 568 },
];

const seed = (dir) => execFileSync(process.execPath, [join(ROOT, "test", "fixtures", "demo.mjs"), "--out", dir]);
await withFixtureServer(seed, (BASE) => withChrome(async ({ send, evaluate }) => {
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (location.origin === ${JSON.stringify(BASE)}) {
      localStorage.setItem("llmtop.style", new URLSearchParams(location.search).get("capture-style"));
    }
  ` });
  await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  for (const theme of ["light", "dark"]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    for (const shot of SHOTS) {
      const style = shot.style ?? "console";
      const url = new URL(shot.path, BASE);
      url.searchParams.set("capture-style", style);
      await send("Page.navigate", { url: url.href });
      // The cards' box once the page has drawn its data and any scan settled: the heading's card, or that card's row.
      const rect = await until(`${shot.name} to draw`, () => evaluate(`(() => {
        if (location.href !== ${JSON.stringify(url.href)} || document.documentElement.dataset.theme !== ${JSON.stringify(theme)}
          || document.querySelector("[data-renderer]")?.dataset.renderer !== ${JSON.stringify(style)}) return null;
        if (!document.querySelector(".card h2") || document.querySelector(".refresh.busy")) return null;
        const h = ${JSON.stringify(shot.heading ?? "")};
        if (!h) return { x: 0, y: 0, width: ${WIDTH}, height: ${HEIGHT} };
        const h2 = [...document.querySelectorAll(".card h2")].find((e) => e.textContent.trim().startsWith(h));
        if (!h2) return null;
        const card = h2.closest(".card"), box = (${Boolean(shot.whole)} ? card.parentElement : card).getBoundingClientRect();
        const contentSelector = ${JSON.stringify(shot.cardContent ?? "")};
        const content = contentSelector ? card.querySelector(contentSelector)?.getBoundingClientRect() : null;
        const height = content ? Math.min(box.height, content.bottom - box.top + 12) : box.height;
        return { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height };
      })()`), 30_000);
      await sleep(400);
      const margin = shot.cardContent ? 0 : MARGIN;
      const clip = shot.heading
        ? { x: rect.x - margin, y: rect.y - margin, width: rect.width + 2 * margin, height: Math.min(rect.height + 2 * margin, shot.height ?? Infinity), scale: 1 }
        : { ...rect, scale: 1 };
      const { data } = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
      const out = join(ROOT, "docs", "assets", `${shot.name}-${theme}.png`);
      writeFileSync(out, Buffer.from(data, "base64"));
      console.log(`${shot.name}-${theme}.png  ${Math.round(clip.width * SCALE)}×${Math.round(clip.height * SCALE)}`);
    }
  }
}));
