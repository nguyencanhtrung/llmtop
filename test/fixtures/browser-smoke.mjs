import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { until, withChrome, withFixtureServer } from "./browser.mjs";

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const [prior, from, to] = [-3, -1, 0].map(day);
const stamp = (date, seconds) => `${date}T12:00:${String(seconds).padStart(2, "0")}Z`;

function seed(dir) {
  const write = (relative, rows) => {
    const path = join(dir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  writeFileSync(join(dir, "llmtop.config.json"), JSON.stringify({
    data: "data", timeZone: "UTC", providers: { codex: { transcripts: "codex" }, agy: { transcripts: "agy" } },
  }));

  const usage = (date, second, id, input, cached, output) => ({
    type: "token_usage_record", timestamp: stamp(date, second),
    payload: { response_id: id, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
  });
  write("codex/rollout-01a2172a-ef3f-7fa1-b51b-ca3045f18001.jsonl", [
    { type: "session_meta", timestamp: stamp(prior, 0), payload: { model: "gpt-6.2-sol" } },
    usage(prior, 1, "prior", 100_000, 0, 2000),
    usage(from, 0, "before", 96_000, 71_000, 900),
    { type: "event_msg", timestamp: stamp(from, 40), payload: {
      type: "item_completed", item: { type: "ContextCompaction", id: "codex-compaction" },
      started_at_ms: Date.parse(stamp(from, 1)), completed_at_ms: Date.parse(stamp(from, 40)),
    } },
    usage(from, 41, "after", 25_000, 0, 600),
  ]);

  const planner = (step, seconds, input, cached, output) => ({
    step_index: step, type: "PLANNER_RESPONSE", created_at: stamp(to, seconds), model: "gemini-4-carbon",
    input_tokens: input, cache_read_tokens: cached, output_tokens: output,
  });
  write("agy/brain/fixture/.system_generated/logs/transcript.jsonl", [
    planner(1, 0, 65_000, 20_000, 700),
    { step_index: 2, type: "CHECKPOINT", source: "SYSTEM", status: "DONE", created_at: stamp(to, 10),
      content: "# Resuming from a compaction\nFixture summary" },
    planner(3, 11, 23_000, 0, 800),
  ]);
}

await withFixtureServer(seed, (base) => withChrome(async ({ send, evaluate }) => {
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (location.origin === ${JSON.stringify(base)}) {
      localStorage.setItem("llmtop.style", new URLSearchParams(location.search).get("fixture-style"));
      localStorage.setItem("llmtop.lang", "en");
    }
  ` });

  async function readPage(style, path, provider, read) {
    const url = new URL(path, base);
    url.search = new URLSearchParams({ from, to, provider, "fixture-style": style }).toString();
    const target = url.href;
    await send("Page.navigate", { url: target });
    return until(`${style} ${path} ${provider || "all providers"}`, () => evaluate(`(() => {
      if (location.href !== ${JSON.stringify(target)} || document.querySelector("[data-renderer]")?.dataset.renderer !== ${JSON.stringify(style)}) return null;
      return (${read})();
    })()`));
  }

  for (const width of [1440, 390]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const style of ["console", "classic", "donut"]) {
      const label = `${style}, ${width}px`;
      const overview = await readPage(style, "/", "", () => {
        const heading = [...document.querySelectorAll(".overview-kpis .kpi .l")].find((el) => el.textContent === "Output / total tokens");
        if (!heading) return null;
        const card = heading.closest(".kpi");
        const value = card.querySelector(".v");
        return {
          value: value.textContent.trim(),
          delta: card.querySelector(".d").textContent.trim(),
          trend: card.querySelector(".spark polyline")?.getAttribute("points") ?? null,
          fits: value.scrollWidth <= value.clientWidth,
        };
      });
      // The two current days generate 1500 output tokens each, versus 2000 in the previous period.
      // Total volume is 232K versus 102K, so a delta or trend based on total would differ.
      assert.deepEqual(overview, {
        value: "3K / 232K", delta: "▲ 50% vs prev. period", trend: "0,2 72,2", fits: true,
      }, `${label} Overview`);

      for (const [provider, values, wait] of [
        ["Codex", ["96K", "25K"], "39 s"],
        ["Antigravity", ["85K", "23K"], "—"],
      ]) {
        const context = await readPage(style, "/context", provider, () => {
          const before = [...document.querySelectorAll("dt")].find((el) => el.textContent === "Request before");
          if (!before) return null;
          const graph = before.closest("dl");
          const panel = graph.closest("section");
          const wait = [...panel.querySelectorAll("dt")].find((el) => el.textContent === "Median wait");
          return {
            labels: [...graph.querySelectorAll("dt")].map((el) => el.textContent),
            values: [...graph.querySelectorAll("dd")].map((el) => el.textContent),
            wait: wait?.nextElementSibling?.textContent ?? null,
            missing: wait?.parentElement.textContent.includes("Timing missing from logs") ?? false,
          };
        });
        assert.deepEqual(context, {
          labels: ["Request before", "Request after"], values, wait, missing: provider === "Antigravity",
        }, `${label} ${provider} Context`);
      }
      console.log(`${label}: Overview and both Context views passed`);
    }
  }
}));
