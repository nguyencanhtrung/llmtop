// Reproducible before/after benchmark for repository identity scan overhead.
// Usage: node scripts/bench-identity.mjs [--baseline <ref>] [--reps <n>]
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { assistant, sid, user, writeTranscript } from "../test/fixtures/build.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const BASELINE_REF = arg("--baseline", "01c3a67");
const REPS = Number(arg("--reps", "5"));

function makeRepo(root, url) {
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
  return root;
}

function makeWorktree(mainRoot, wtRoot, name) {
  const gd = join(mainRoot, ".git", "worktrees", name);
  mkdirSync(gd, { recursive: true });
  writeFileSync(join(gd, "commondir"), "../..\n");
  mkdirSync(wtRoot, { recursive: true });
  writeFileSync(join(wtRoot, ".git"), `gitdir: ${gd}\n`);
  return wtRoot;
}

function buildCorpusA(dataDir, repoBase) {
  const transcripts = join(dataDir, "transcripts");
  const repos = [];
  for (let r = 0; r < 5; r++) {
    const main = makeRepo(join(repoBase, `repo-${r}`), `https://github.com/team/repo-${r}.git`);
    const wt1 = makeWorktree(main, join(repoBase, `repo-${r}-wt1`), "wt1");
    const wt2 = makeWorktree(main, join(repoBase, `repo-${r}-wt2`), "wt2");
    repos.push([main, wt1, wt2]);
  }
  const files = [];
  for (let i = 0; i < 200; i++) {
    const group = repos[i % 5];
    const cwd = group[i % 3];
    const target = group[(i + 1) % 3];
    const id = sid(1000 + i);
    const recs = [user("2026-11-01T01:00:00Z", `prompt-${i}`, { cwd })];
    for (let q = 0; q < 4; q++) {
      const content = q < 2
        ? [{ type: "tool_use", id: `t-${i}-${q}`, name: "Edit", input: { file_path: join(target, `f${q}.ts`) } }]
        : [{ type: "text", text: `ok-${q}` }];
      recs.push(assistant(`2026-11-01T01:0${q + 1}:00Z`, `m-${i}-${q}`, { input_tokens: 100, output_tokens: 20 }, { rec: { cwd }, content }));
    }
    files.push({ id, cwd, path: writeTranscript(transcripts, `proj-${i % 5}`, id, recs) });
  }
  return { transcripts, files };
}

function buildCorpusB(dataDir, repoBase) {
  const transcripts = join(dataDir, "transcripts");
  const files = [];
  for (let i = 0; i < 100; i++) {
    const root = makeRepo(join(repoBase, `proj-${i}`), `https://github.com/team/proj-${i}.git`);
    const id = sid(2000 + i);
    const recs = [
      user("2026-11-01T01:00:00Z", `prompt-${i}`, { cwd: root }),
      assistant("2026-11-01T01:01:00Z", `m-${i}-0`, { input_tokens: 100, output_tokens: 20 }, {
        rec: { cwd: root }, content: [{ type: "tool_use", id: `t-${i}`, name: "Edit", input: { file_path: join(root, "a.ts") } }],
      }),
      assistant("2026-11-01T01:02:00Z", `m-${i}-1`, { input_tokens: 100, output_tokens: 20 }, { rec: { cwd: root } }),
    ];
    files.push({ id, cwd: root, path: writeTranscript(transcripts, `proj-${i}`, id, recs) });
  }
  return { transcripts, files };
}

function writeCfg(dir, transcripts, machines = {}) {
  const cfgPath = join(dir, "config.json");
  const data = join(dir, "data");
  writeFileSync(cfgPath, JSON.stringify({
    providers: { claude: { transcripts }, codex: { transcripts: join(dir, "codex") }, agy: { transcripts: join(dir, "agy") } },
    data,
    timeZone: "UTC",
    machines,
  }));
  return { cfgPath, data };
}

async function timeScan(rootDir, cfgPath) {
  const { loadConfig } = await import(join(rootDir, "src/config.mjs"));
  const { scan } = await import(join(rootDir, "src/scan.mjs"));
  const cfg = loadConfig(cfgPath);
  const phases = { find: 0, read: 0, finish: 0 };
  let curStep = null, stepStart = 0;
  const t0 = performance.now();
  await scan(cfg, {
    onProgress(p) {
      const now = performance.now();
      if (p.step !== curStep) {
        if (curStep && Object.hasOwn(phases, curStep)) phases[curStep] += now - stepStart;
        curStep = p.step;
        stepStart = now;
      }
    },
  });
  const end = performance.now();
  if (curStep && Object.hasOwn(phases, curStep)) phases[curStep] += end - stepStart;
  return { total: end - t0, ...phases };
}

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    median: Number(s[Math.floor(s.length / 2)].toFixed(1)),
    min: Number(s[0].toFixed(1)),
    max: Number(s[s.length - 1].toFixed(1)),
  };
}

function summarizeRuns(runs) {
  return {
    total: stats(runs.map((r) => r.total)),
    find: stats(runs.map((r) => r.find)),
    read: stats(runs.map((r) => r.read)),
    finish: stats(runs.map((r) => r.finish)),
  };
}

function nonTmpRepoBase() {
  const base = join(os.homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "llmtop-bench-repos-"));
}

async function runCorpusBench(name, buildFn, rootDir, { isCandidate = false } = {}) {
  const runs = { first: [], rebuild: [], repeat: [], append: [], localRenameProjects: [], ...(isCandidate ? { localUpdateIds: [] } : {}) };
  let localRenameUpserts = null, localIdsUpserts = null;
  for (let rep = 0; rep < REPS; rep++) {
    const tmp = mkdtempSync(join(os.tmpdir(), `llmtop-b59-${name}-`));
    const repoBase = nonTmpRepoBase();
    try {
      const { transcripts, files } = buildFn(tmp, repoBase);
      const { cfgPath, data } = writeCfg(tmp, transcripts);
      runs.first.push(await timeScan(rootDir, cfgPath));
      runs.repeat.push(await timeScan(rootDir, cfgPath));
      rmSync(join(data, "usage.db"));
      runs.rebuild.push(await timeScan(rootDir, cfgPath));
      const f0 = files[0];
      appendFileSync(f0.path, JSON.stringify(assistant("2026-11-01T02:00:00Z", `m-app-${rep}`, { input_tokens: 50, output_tokens: 10 }, { rec: { cwd: f0.cwd } })) + "\n");
      runs.append.push(await timeScan(rootDir, cfgPath));
      if (rep === 0) {
        const db = new DatabaseSync(join(data, "usage.db"));
        db.exec("CREATE TABLE up_log(n); CREATE TRIGGER tr_up AFTER UPDATE ON sessions BEGIN INSERT INTO up_log VALUES(1); END;");
        db.close();
      }
      const projPath = join(data, "archive", "claude", "projects.json");
      const curProj = JSON.parse(readFileSync(projPath, "utf8"));
      curProj[f0.id] = "renamed-local-proj";
      writeFileSync(projPath, JSON.stringify(curProj));
      runs.localRenameProjects.push(await timeScan(rootDir, cfgPath));
      if (rep === 0) {
        const db = new DatabaseSync(join(data, "usage.db"));
        localRenameUpserts = db.prepare("SELECT COUNT(*) n FROM up_log").get().n;
        db.exec("DELETE FROM up_log");
        db.close();
      }
      if (isCandidate) {
        const sideIds = join(data, "archive", "claude", "project-ids.json");
        const curIds = JSON.parse(readFileSync(sideIds, "utf8"));
        curIds[f0.id] = "git:github.com/team/renamed-local";
        writeFileSync(sideIds, JSON.stringify(curIds));
        runs.localUpdateIds.push(await timeScan(rootDir, cfgPath));
        if (rep === 0) {
          const db = new DatabaseSync(join(data, "usage.db"));
          localIdsUpserts = db.prepare("SELECT COUNT(*) n FROM up_log").get().n;
          db.close();
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(repoBase, { recursive: true, force: true });
    }
  }
  const out = Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, summarizeRuns(v)]));
  out.localRenameUpserts = localRenameUpserts;
  if (isCandidate) out.localIdsUpserts = localIdsUpserts;
  return out;
}

async function runMirrorBench(name, buildFn, rootDir, isCandidate) {
  const runs = {
    metaRenameProjects: [],
    repeatMirror: [],
    ...(isCandidate ? { metaUpdateIds: [] } : {}),
  };
  let renameUpserts = 0, idsUpserts = null;
  for (let rep = 0; rep < REPS; rep++) {
    const remote = mkdtempSync(join(os.tmpdir(), `llmtop-b59-rem-${name}-`));
    const client = mkdtempSync(join(os.tmpdir(), `llmtop-b59-cli-${name}-`));
    const repoBase = nonTmpRepoBase();
    try {
      const { transcripts, files } = buildFn(remote, repoBase);
      const { cfgPath: rCfg, data: rData } = writeCfg(remote, transcripts);
      await timeScan(rootDir, rCfg);
      const { cfgPath: cCfg, data: cData } = writeCfg(client, join(client, "empty-tx"), { box: { host: "box.example" } });
      cpSync(join(rData, "archive"), join(cData, "remotes", "box", "archive"), { recursive: true });
      await timeScan(rootDir, cCfg);
      if (rep === 0) {
        const db = new DatabaseSync(join(cData, "usage.db"));
        db.exec("CREATE TABLE up_log(n); CREATE TRIGGER tr_up AFTER UPDATE ON sessions BEGIN INSERT INTO up_log VALUES(1); END; CREATE TRIGGER tr_ins AFTER INSERT ON sessions BEGIN INSERT INTO up_log VALUES(1); END;");
        db.close();
      }
      const projPath = join(cData, "remotes", "box", "archive", "claude", "projects.json");
      const curProj = JSON.parse(readFileSync(projPath, "utf8"));
      curProj[files[0].id] = "renamed-mirror-proj";
      writeFileSync(projPath, JSON.stringify(curProj));
      runs.metaRenameProjects.push(await timeScan(rootDir, cCfg));
      if (rep === 0) {
        const db = new DatabaseSync(join(cData, "usage.db"));
        renameUpserts = db.prepare("SELECT COUNT(*) n FROM up_log").get().n;
        db.exec("DELETE FROM up_log");
        db.close();
      }
      runs.repeatMirror.push(await timeScan(rootDir, cCfg));
      if (isCandidate) {
        const idsPath = join(cData, "remotes", "box", "archive", "claude", "project-ids.json");
        const curIds = JSON.parse(readFileSync(idsPath, "utf8"));
        curIds[files[0].id] = "git:github.com/team/renamed-mirror";
        writeFileSync(idsPath, JSON.stringify(curIds));
        runs.metaUpdateIds.push(await timeScan(rootDir, cCfg));
        if (rep === 0) {
          const db = new DatabaseSync(join(cData, "usage.db"));
          idsUpserts = db.prepare("SELECT COUNT(*) n FROM up_log").get().n;
          db.close();
        }
      }
    } finally {
      rmSync(remote, { recursive: true, force: true });
      rmSync(client, { recursive: true, force: true });
      rmSync(repoBase, { recursive: true, force: true });
    }
  }
  return {
    metaRenameProjects: summarizeRuns(runs.metaRenameProjects),
    renameUpserts,
    repeatMirror: summarizeRuns(runs.repeatMirror),
    ...(isCandidate ? { metaUpdateIds: summarizeRuns(runs.metaUpdateIds), idsUpserts } : {}),
  };
}

function runRsyncBench(rootDir) {
  const src = mkdtempSync(join(os.tmpdir(), "llmtop-b59-rsync-src-"));
  const dst = mkdtempSync(join(os.tmpdir(), "llmtop-b59-rsync-dst-"));
  const repoBase = nonTmpRepoBase();
  try {
    const { transcripts } = buildCorpusA(src, repoBase);
    const { cfgPath, data } = writeCfg(src, transcripts);
    spawnSync(process.execPath, [join(rootDir, "bin", "llmtop.mjs"), "scan"], {
      env: { ...process.env, LLMTOP_CONFIG: cfgPath, LLMTOP_NO_SYNC: "1" },
      encoding: "utf8",
    });
    const archiveDir = `${join(data, "archive")}/`;
    const initial = [], incremental = [];
    for (let rep = 0; rep < REPS; rep++) {
      const stage = join(dst, `rep-${rep}`);
      mkdirSync(stage, { recursive: true });
      const t0 = performance.now();
      const r1 = spawnSync("rsync", ["-rt", "--checksum", archiveDir, stage], { encoding: "utf8" });
      if (r1.status !== 0) throw new Error(`rsync failed: ${r1.stderr}`);
      initial.push(performance.now() - t0);
      const t1 = performance.now();
      const r2 = spawnSync("rsync", ["-rt", "--checksum", archiveDir, stage], { encoding: "utf8" });
      if (r2.status !== 0) throw new Error(`rsync incremental failed: ${r2.stderr}`);
      incremental.push(performance.now() - t1);
    }
    return {
      note: "Local rsync -rt --checksum on Corpus A archive (200 sessions); excludes SSH handshake latency.",
      initial: stats(initial),
      unchangedChecksumCheck: stats(incremental),
    };
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
    rmSync(repoBase, { recursive: true, force: true });
  }
}

function measureCounters(name, buildFn, rootDir) {
  const tmp = mkdtempSync(join(os.tmpdir(), `llmtop-b59-cnt-${name}-`));
  const repoBase = nonTmpRepoBase();
  try {
    const { transcripts, files } = buildFn(tmp, repoBase);
    const { cfgPath, data } = writeCfg(tmp, transcripts);
    const countOpens = (script) => {
      const wrapped = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        let n = 0;
        const orig = fs.readFileSync;
        fs.readFileSync = (p, ...rest) => { if (typeof p === "string" && p.endsWith("/.git/config")) n++; return orig(p, ...rest); };
        syncBuiltinESMExports();
        ${script}
        console.log(JSON.stringify({ gitConfigReads: n }));
      `;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", wrapped], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return JSON.parse(r.stdout.trim()).gitConfigReads;
    };
    const firstGitConfigReads = countOpens(`import { loadConfig } from "${rootDir}/src/config.mjs"; import { scan } from "${rootDir}/src/scan.mjs"; await scan(loadConfig("${cfgPath}"));`);
    const sideIds = join(data, "archive", "claude", "project-ids.json");
    const sideNames = join(data, "archive", "claude", "projects.json");
    const mtimeBefore = {
      ids: existsSync(sideIds) ? statSync(sideIds).mtimeMs : null,
      names: statSync(sideNames).mtimeMs,
    };
    const repeatGitConfigReads = countOpens(`import { loadConfig } from "${rootDir}/src/config.mjs"; import { scan } from "${rootDir}/src/scan.mjs"; await scan(loadConfig("${cfgPath}"));`);
    const mtimeAfter = {
      ids: existsSync(sideIds) ? statSync(sideIds).mtimeMs : null,
      names: statSync(sideNames).mtimeMs,
    };
    const f0 = files[0];
    appendFileSync(f0.path, JSON.stringify(assistant("2026-11-01T02:00:00Z", "m-cnt-app", { input_tokens: 50, output_tokens: 10 }, { rec: { cwd: f0.cwd } })) + "\n");
    const appendGitConfigReads = countOpens(`import { loadConfig } from "${rootDir}/src/config.mjs"; import { scan } from "${rootDir}/src/scan.mjs"; await scan(loadConfig("${cfgPath}"));`);
    return {
      firstGitConfigReads,
      repeatGitConfigReads,
      appendGitConfigReads,
      sidecarsRewrittenOnRepeat: mtimeBefore.ids !== mtimeAfter.ids || mtimeBefore.names !== mtimeAfter.names,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(repoBase, { recursive: true, force: true });
  }
}

const baselineDir = mkdtempSync(join(os.tmpdir(), "llmtop-bench-base-"));
try {
  const arch = spawnSync("git", ["-C", REPO, "archive", BASELINE_REF], { maxBuffer: 64 * 1024 * 1024 });
  if (arch.status !== 0) throw new Error(`git archive ${BASELINE_REF} failed: ${arch.stderr}`);
  const untar = spawnSync("tar", ["-x", "-C", baselineDir], { input: arch.stdout });
  if (untar.status !== 0) throw new Error(`tar extract failed: ${untar.stderr}`);

  const results = {
    env: {
      node: process.version,
      os: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model,
      reps: REPS,
      baselineCommit: BASELINE_REF,
      candidateCommit: spawnSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim(),
    },
    corpusA: {
      baseline: await runCorpusBench("a-base", buildCorpusA, baselineDir),
      candidate: await runCorpusBench("a-cand", buildCorpusA, REPO, { isCandidate: true }),
      baselineCounters: measureCounters("a-base", buildCorpusA, baselineDir),
      candidateCounters: measureCounters("a-cand", buildCorpusA, REPO),
    },
    corpusB: {
      baseline: await runCorpusBench("b-base", buildCorpusB, baselineDir),
      candidate: await runCorpusBench("b-cand", buildCorpusB, REPO, { isCandidate: true }),
      baselineCounters: measureCounters("b-base", buildCorpusB, baselineDir),
      candidateCounters: measureCounters("b-cand", buildCorpusB, REPO),
    },
    mirrorCorpusA: {
      baseline: await runMirrorBench("a-base", buildCorpusA, baselineDir, false),
      candidate: await runMirrorBench("a-cand", buildCorpusA, REPO, true),
    },
    mirrorCorpusB: {
      baseline: await runMirrorBench("b-base", buildCorpusB, baselineDir, false),
      candidate: await runMirrorBench("b-cand", buildCorpusB, REPO, true),
    },
    remoteTransfer: runRsyncBench(REPO),
  };
  console.log(JSON.stringify(results, null, 2));
} finally {
  rmSync(baselineDir, { recursive: true, force: true });
}
