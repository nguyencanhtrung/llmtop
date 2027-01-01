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

// Focused UI contract checks: inject identity metadata over synthetic transcript data.
// Source/archive identity derivation is covered by the backend integration tests.
await withFixtureServer(seed, (base) => withChrome(async ({ send, evaluate }) => {
  const ids = ["git:example.test/one/dashboard", "git:example.test/two/dashboard"];
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (location.origin === ${JSON.stringify(base)}) {
      const params = new URLSearchParams(location.search);
      localStorage.setItem("llmtop.style", params.get("fixture-style") || "console");
      localStorage.setItem("llmtop.lang", params.get("fixture-lang") || "en");
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (String(args[0]).endsWith("/api/data")) {
          const data = await response.json();
          data.projectIds = ${JSON.stringify(ids)};
          data.projectNames = params.has("unique") ? ["unique", "dashboard"] : ["dashboard", "dashboard"];
          data.projectAllNames = data.projectNames.map((n) => [n]);
          data.projects = params.has("relabel") ? ["dashboard · changed one", "dashboard · changed two"] : ["dashboard · one", "dashboard · two"];
          data.sessions.forEach((session, index) => { session.p = index % 2; });
          return new Response(JSON.stringify(data), { status: 200, headers: response.headers });
        }
        return response;
      };
    }
  ` });
  async function navigate(style, project = "", extra = {}, path = "/sessions") {
    const url = new URL(path, base);
    url.search = new URLSearchParams({ range: "all", project, "fixture-style": style, ...extra }).toString();
    await send("Page.navigate", { url: url.href });
    await until("identity page", () => evaluate(`location.pathname === ${JSON.stringify(path)} && document.querySelector('[data-renderer]')?.dataset.renderer === ${JSON.stringify(style)}`));
  }
  const selected = () => evaluate('new URLSearchParams(location.search).get("project")');
  async function click(expression) {
    assert.equal(await evaluate(`(() => { const el = ${expression}; if (!el || !el.getClientRects().length) return false; el.click(); return true; })()`), true, expression);
  }
  for (const width of [1440, 390]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const style of ["classic", "console", "donut"]) {
      const label = `identity ${style} ${width}px`;
      await navigate(style, ids[1]);
      await until(label, () => evaluate(`document.querySelector('main').textContent.includes('dashboard · two')`));
      assert.equal(await selected(), ids[1], label);
      assert.equal(await evaluate('document.querySelectorAll("main table tbody tr").length'), 1, `${label} excludes the other same-name repository`);
      assert.equal(await evaluate('!!document.querySelector(".project-filter-error")'), false, label);

      await navigate(style, ids[1], { relabel: "1" });
      await until(`${label} changed labels`, () => evaluate(`document.querySelector('main').textContent.includes('dashboard · changed two')`));
      assert.equal(await selected(), ids[1], `${label} stable ID after label changes`);

      await navigate(style, "unique", { unique: "1" });
      await until(`${label} legacy migration`, async () => (await selected()) === ids[0]);
      for (const [value, lang, text] of [["dashboard", "en", "matches multiple repositories"], ["missing", "en", "could not be found"], ["dashboard", "vi", "khớp nhiều kho mã"], ["missing", "vi", "Không tìm thấy"]]) {
        await navigate(style, value, { "fixture-lang": lang });
        await until(`${label} ${value} ${lang}`, () => evaluate(`document.querySelector('.project-filter-error')?.textContent.includes(${JSON.stringify(text)})`));
        assert.equal(await evaluate('!!document.querySelector(".overview-kpis, .record-table, .sessions-table, main table")'), false, `${label} invalid filter suppresses metrics`);
        assert.equal(await selected(), value, `${label} invalid URL retained`);
        await click('document.querySelector(".project-filter-error button")');
        await until(`${label} reset`, async () => !(await selected()));
      }

      // The same ChoiceList drives desktop and the mobile draft sheet.
      await navigate(style);
      if (width === 390) {
        await click('[...document.querySelectorAll(".console-mobile-bar button, .console-mobile-filters button, .console-filter-mobile button")].find(el => el.textContent.startsWith("Filters"))');
        await click('[...document.querySelectorAll(".console-mobile-choices button")].find(el => el.textContent.startsWith("Project"))');
      } else {
        await click(style === "classic" ? 'document.querySelector(\'[aria-label="Project"][aria-haspopup="listbox"]\')' : 'document.querySelector(\'[aria-label="Project"][aria-haspopup="dialog"]\')');
      }
      await click('[...document.querySelectorAll(".console-choice, [role=option]")].find(el => el.textContent.includes("dashboard · two"))');
      if (width === 390) await click('[...document.querySelectorAll(".console-mobile-submit button")].find(el => el.textContent === "Apply")');
      await until(`${label} dropdown ID`, async () => (await selected()) === ids[1]);

      await navigate(style);
      await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))');
      await until(`${label} palette`, () => evaluate('!!document.querySelector(".command-palette input")'));
      await evaluate(`(() => { const input = document.querySelector('.command-palette input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'project:dashboard'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await until(`${label} palette choices`, () => evaluate(`document.querySelector('.command-results')?.textContent.includes('dashboard · two')`));
      await click('[...document.querySelectorAll(".command-results button")].find(el => el.textContent.includes("dashboard · two"))');
      await until(`${label} palette ID`, async () => (await selected()) === ids[1]);

      await navigate(style, "", {}, "/projects");
      await until(`${label} project rows`, () => evaluate('!!document.querySelector("a.breakdown-count")'));
      const href = await evaluate('document.querySelector("a.breakdown-count").href');
      assert.ok(ids.includes(new URL(href).searchParams.get("project")), `${label} project count link emits ID`);
      await click('document.querySelector("a.breakdown-count")');
      await until(`${label} project drilldown`, async () => ids.includes(await selected()));
      assert.equal(await evaluate('location.pathname'), "/sessions", `${label} project drilldown view`);
      console.log(`${label}: stable IDs, legacy feedback, controls and drilldowns passed`);
    }
  }
}));

// A range ending on the 1st puts that month's label under the last column, where it must not widen the page. A range
// starting the day before a 1st puts two month labels next to each other, where they must not overlap; over 90 days the last label must not move onto the one before.
// The 1st of the current UTC month is never in the future, whatever day the check runs.
// Fixed past ranges cover 14, 30, 60 and 90 days starting on the 30th/31st so AC 2 and AC 3 do not depend on the date.
const first = `${to.slice(0, 7)}-01`;
const shift = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const back = shift(first, -13), eve = shift(`${back.slice(0, 7)}-01`, -1);
const ranges = [
  [back, first], [eve, shift(eve, 13)], [shift(first, -89), first],
  ["2026-10-31", "2026-11-13"], ["2026-11-30", "2026-12-29"], ["2026-10-31", "2026-12-29"], ["2026-09-30", "2026-12-28"],
];
const countFirsts = (from, to) => {
  let n = 0;
  for (let d = Date.parse(from); d <= Date.parse(to); d += 86_400_000) n += new Date(d).getUTCDate() === 1;
  return n;
};
const countMonths = (from, to) => countFirsts(shift(from, 1), to) + 1;

function seedFirst(dir) {
  writeFileSync(join(dir, "llmtop.config.json"), JSON.stringify({
    data: "data", timeZone: "UTC", providers: { codex: { transcripts: "codex" } },
  }));
  mkdirSync(join(dir, "codex"));
  writeFileSync(join(dir, "codex/rollout-01a2172a-ef3f-7fa1-b51b-ca3045f18002.jsonl"), [
    { type: "session_meta", timestamp: stamp("2026-09-30", 0), payload: { model: "gpt-6.2-sol" } },
    { type: "token_usage_record", timestamp: stamp("2026-10-31", 0), payload: { response_id: "before", usage: { input_tokens: 96_000, cached_input_tokens: 71_000, output_tokens: 900 } } },
    { type: "event_msg", timestamp: stamp("2026-10-31", 40), payload: { type: "item_completed", item: { type: "ContextCompaction", id: "c1" }, started_at_ms: Date.parse(stamp("2026-10-31", 1)), completed_at_ms: Date.parse(stamp("2026-10-31", 40)) } },
    { type: "token_usage_record", timestamp: stamp("2026-10-31", 41), payload: { response_id: "after", usage: { input_tokens: 25_000, cached_input_tokens: 0, output_tokens: 600 } } },
    ...["2025-10-31", "2026-12-01", "2026-12-10", eve, back, first].map((date) => ({
      type: "token_usage_record", timestamp: stamp(date, 1),
      payload: { response_id: date, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
    })),
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
}

await withFixtureServer(seedFirst, (base) => withChrome(async ({ send, evaluate }) => {
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (location.origin === ${JSON.stringify(base)}) {
      const p = new URLSearchParams(location.search);
      localStorage.setItem("llmtop.style", p.get("fixture-style"));
      localStorage.setItem("llmtop.lang", p.get("fixture-lang") || "vi");
    }
  ` });
  for (const width of [320, 360, 390]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const style of ["console", "classic", "donut"]) {
      for (const lang of ["en", "vi"]) {
        const label = `activity phone ${style} ${width}px ${lang}`;
        const target = `${base}/activity?${new URLSearchParams({ range: "all", "fixture-style": style, "fixture-lang": lang })}`;
        await send("Page.navigate", { url: target });
        const act = await until(label, () => evaluate(`(() => {
          if (location.href !== ${JSON.stringify(target)} || document.querySelector("[data-renderer]")?.dataset.renderer !== ${JSON.stringify(style)} || document.fonts.status !== "loaded") return null;
          const ttl = [...document.querySelectorAll(".ttl")].find((el) => el.querySelector(".link") && el.querySelector(".ib"));
          if (!ttl) return null;
          const h2 = ttl.querySelector("h2").getBoundingClientRect();
          const link = ttl.querySelector(".link").getBoundingClientRect();
          const ibRect = ttl.querySelector(".ib").getBoundingClientRect();
          return {
            scrollWidth: document.documentElement.scrollWidth,
            h2: { left: h2.left, right: h2.right, width: h2.width },
            link: { left: link.left, right: link.right, width: link.width },
            ib: { left: ibRect.left, right: ibRect.right, width: ibRect.width },
          };
        })()`));
        await evaluate(`(() => { const ttl = [...document.querySelectorAll(".ttl")].find((el) => el.querySelector(".link") && el.querySelector(".ib")); ttl.querySelector(".ib").click(); })()`);
        const pop = await until(`${label} popover`, () => evaluate(`(() => {
          const r = document.querySelector(".pop.note")?.getBoundingClientRect();
          return r && r.width > 0 ? { left: r.left, right: r.right } : null;
        })()`));
        await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
        assert.ok(act.scrollWidth <= width, `${label} overflow: ${JSON.stringify(act)}`);
        for (const key of ["h2", "link", "ib"]) {
          const r = act[key];
          assert.ok(r.width > 0 && r.left >= 0 && r.right <= width, `${label} ${key}: ${JSON.stringify(r)}`);
        }
        assert.ok(pop.left >= 0 && pop.right <= width, `${label} popover: ${JSON.stringify(pop)}`);
        console.log(`${label}: passed`);
      }
      for (const [from, to] of [...ranges, ...(width === 320 ? [["2026-12-10", "2026-12-16"], ...(style === "console" ? [["2025-10-31", "2026-02-17"]] : [])] : [])]) {
        const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
        const label = `month labels ${style} ${width}px ${from} to ${to}`;
        const target = `${base}/?${new URLSearchParams({ from, to, "fixture-style": style, "fixture-lang": "vi" })}`;
        await send("Page.navigate", { url: target });
        const page = await until(label, () => evaluate(`(() => {
          if (location.href !== ${JSON.stringify(target)} || document.querySelector("[data-renderer]")?.dataset.renderer !== ${JSON.stringify(style)} || document.fonts.status !== "loaded") return null;
          const plot = document.querySelector(".plot");
          if (!plot || plot.querySelectorAll(".col").length !== ${days}) return null;
          const nums = [], months = [];
          for (const x of plot.querySelectorAll(".x")) {
            const walk = document.createTreeWalker(x, NodeFilter.SHOW_TEXT);
            for (let n; (n = walk.nextNode());) {
              const g = document.createRange();
              g.selectNodeContents(n);
              const b = g.getBoundingClientRect();
              if (b.right > b.left && getComputedStyle(n.parentElement).visibility === "visible") {
                (n.parentElement.closest("em") ? months : nums).push({ t: n.textContent, left: b.left, right: b.right });
              }
            }
          }
          const card = plot.closest(".card, section");
          const cardLeft = card.getBoundingClientRect().left + card.clientLeft;
          return { nums, months, cardLeft, width: document.documentElement.scrollWidth };
        })()`));
        const { nums, months, cardLeft } = page;
        const closeNums = nums.slice(1).map((m, i) => [nums[i].t, m.t, Math.round((m.left - nums[i].right) * 10) / 10]).filter((v) => v[2] < 1);
        const ones = nums.filter((n) => n.t === "1").length;
        assert.ok(months.length === countMonths(from, to), `${label} month count: ${JSON.stringify(months)}`);
        assert.ok(page.width <= width, `${label} overflow: ${page.width}`);
        assert.ok(months.every((m, i) => !i || months[i - 1].right < m.left), `${label} month overlap: ${JSON.stringify(months)}`);
        if (days <= 90) {
          assert.ok(months[0].left >= cardLeft + 2, `${label} first month border: ${months[0].left - cardLeft}px`);
          assert.ok(months.at(-1).right <= width, `${label} last month right: ${months.at(-1).right} > ${width}`);
          assert.ok(closeNums.length === 0, `${label} day numbers too close: ${JSON.stringify(closeNums)}`);
          assert.ok(ones === countFirsts(from, to), `${label} missing 1st of month: ${ones}/${countFirsts(from, to)}`);
          if (days <= 7) assert.equal(nums.length, days, `${label} short range numbers: ${nums.length}/${days}`);
        }
        console.log(`${label}: passed`);
      }
    }
  }
}));
