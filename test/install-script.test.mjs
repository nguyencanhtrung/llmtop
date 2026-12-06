import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, "scripts", "install.sh");

function findSystemCmd(name) {
  const res = spawnSync("which", [name], { encoding: "utf8" });
  if (res.status === 0) return res.stdout.trim().split("\n")[0];
  return null;
}

function makeIsolatedSysBin(dir, exclude = []) {
  mkdirSync(dir, { recursive: true });
  const tools = [
    "awk",
    "basename",
    "bash",
    "cat",
    "chmod",
    "curl",
    "dirname",
    "env",
    "grep",
    "gzip",
    "head",
    "id",
    "mkdir",
    "mktemp",
    "rm",
    "sed",
    "sh",
    "sha256sum",
    "shasum",
    "tar",
    "tr",
    "uname",
    "wget",
    "xargs",
  ];
  for (const t of tools) {
    if (exclude.includes(t)) continue;
    const p = findSystemCmd(t);
    if (p) {
      try {
        symlinkSync(p, join(dir, t));
      } catch {
        // ignore if already exists
      }
    }
  }
}

function writeExecutable(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

function runInstaller(args = [], { env = {}, input = "" } = {}) {
  return spawnSync(findSystemCmd("bash") || "bash", [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      NO_COLOR: "1",
      LLMTOP_STDIN_PROMPTS: "1",
      SHELL: "/bin/bash",
      ...env,
    },
  });
}

function runInstallerAsync(args = [], { env = {}, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(findSystemCmd("bash") || "bash", [SCRIPT, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        NO_COLOR: "1",
        LLMTOP_STDIN_PROMPTS: "1",
        SHELL: "/bin/bash",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

test("scripts/install.sh passes bash syntax check", () => {
  const res = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
});

test("scripts/install.sh --help and make install ARGS='--help' print usage", () => {
  const direct = runInstaller(["--help"]);
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /Usage: install\.sh \[options\]/);
  assert.match(direct.stdout, /--with-sync/);
  assert.match(direct.stdout, /--dry-run/);

  const viaMake = spawnSync("make", ["install", "ARGS=--help"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(viaMake.status, 0, viaMake.stderr);
  assert.match(viaMake.stdout, /Usage: install\.sh \[options\]/);
});

test("happy path with compatible node, npm, ssh, rsync installs llmtop@latest", () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-happy-"));
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    const npmPrefix = join(tmp, "npm-global");
    const npmLog = join(tmp, "npm.log");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(npmPrefix, "bin"), { recursive: true });
    makeIsolatedSysBin(binDir);

    // Real compatible node
    symlinkSync(process.execPath, join(binDir, "node"));

    // Stub npm that creates llmtop binary in npmPrefix/bin
    writeExecutable(
      join(binDir, "npm"),
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${npmLog}"
if [ "\${1:-}" = "prefix" ] && [ "\${2:-}" = "-g" ]; then
  echo "${npmPrefix}"
  exit 0
fi
if [ "\${1:-}" = "-v" ]; then
  echo "10.9.0"
  exit 0
fi
if [ "\${1:-}" = "install" ]; then
  cat > "${npmPrefix}/bin/llmtop" <<'EOS'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "0.1.99"; exit 0; fi
EOS
  chmod +x "${npmPrefix}/bin/llmtop"
  exit 0
fi
exit 0
`,
    );

    // Stub ssh & rsync
    writeExecutable(join(binDir, "ssh"), "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(join(binDir, "rsync"), "#!/usr/bin/env bash\nexit 0\n");

    const res = runInstaller([], {
      env: {
        HOME: home,
        PATH: `${binDir}:${join(npmPrefix, "bin")}`,
      },
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /\[1\/5\] Checking platform/);
    assert.match(res.stdout, /\[2\/5\] Checking Node\.js/);
    assert.match(res.stdout, /\[3\/5\] Checking optional multi-server sync tools/);
    assert.match(res.stdout, /\[4\/5\] Installing llmtop@latest via npm/);
    assert.match(res.stdout, /\[5\/5\] Verifying installation & PATH/);
    assert.match(res.stdout, /llmtop 0\.1\.99/);
    assert.match(readFileSync(npmLog, "utf8"), /install -g llmtop@latest/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing node prompts user and exits non-zero when declined", () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-nonode-"));
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    mkdirSync(home, { recursive: true });
    makeIsolatedSysBin(binDir);

    const res = runInstaller([], {
      input: "n\n",
      env: {
        HOME: home,
        PATH: binDir,
        LLMTOP_NODE_DIR: join(tmp, "node-local"),
      },
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stdout, /node is not installed or not on PATH/);
    assert.match(res.stdout, /user-local, NO sudo required/i);
    assert.match(res.stderr, /Cannot continue without a compatible Node\.js & npm/);
    assert.equal(existsSync(join(tmp, "node-local")), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("unsupported Node v23.5.0 is rejected with clear FTS5 explanation", () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-node23-"));
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    mkdirSync(home, { recursive: true });
    makeIsolatedSysBin(binDir);

    writeExecutable(
      join(binDir, "node"),
      `#!/usr/bin/env bash
if [ "\${1:-}" = "-v" ]; then echo "v23.5.0"; exit 0; fi
exit 1
`,
    );

    const res = runInstaller([], {
      input: "n\n",
      env: {
        HOME: home,
        PATH: binDir,
        LLMTOP_NODE_DIR: join(tmp, "node-local"),
      },
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stdout, /Node v23\.5\.0 is unsupported.*FTS5/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("full user-local Node.js install from local mirror verifies SHA-256, extracts, installs llmtop, and updates PATH", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-mirror-"));
  let server;
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    const pkgStage = join(tmp, "pkg-stage");
    const distDir = join(tmp, "dist");
    const nodeLocalDir = join(tmp, "node-local");
    const npmPrefix = join(tmp, "npm-global");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(pkgStage, "node-v24.1.0-linux-x64", "bin"), { recursive: true });
    mkdirSync(distDir, { recursive: true });
    mkdirSync(join(npmPrefix, "bin"), { recursive: true });
    makeIsolatedSysBin(binDir);

    // Build fake Node 24 tarball wrapping process.execPath
    writeExecutable(
      join(pkgStage, "node-v24.1.0-linux-x64", "bin", "node"),
      `#!/usr/bin/env bash
exec "${process.execPath}" "$@"
`,
    );
    writeExecutable(
      join(pkgStage, "node-v24.1.0-linux-x64", "bin", "npm"),
      `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "prefix" ] && [ "\${2:-}" = "-g" ]; then
  echo "${npmPrefix}"
  exit 0
fi
if [ "\${1:-}" = "-v" ]; then
  echo "10.9.0"
  exit 0
fi
if [ "\${1:-}" = "install" ]; then
  cat > "${npmPrefix}/bin/llmtop" <<'EOS'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "0.1.99"; exit 0; fi
EOS
  chmod +x "${npmPrefix}/bin/llmtop"
  exit 0
fi
exit 0
`,
    );

    const tarballName = "node-v24.1.0-linux-x64.tar.gz";
    const tarballPath = join(distDir, tarballName);
    const tarRes = spawnSync(
      "tar",
      ["-czf", tarballPath, "-C", pkgStage, "node-v24.1.0-linux-x64"],
      { encoding: "utf8" },
    );
    assert.equal(tarRes.status, 0, tarRes.stderr);

    const sha = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
    writeFileSync(join(distDir, "SHASUMS256.txt"), `${sha}  ${tarballName}\n`, "utf8");

    // Stub ssh & rsync
    writeExecutable(join(binDir, "ssh"), "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(join(binDir, "rsync"), "#!/usr/bin/env bash\nexit 0\n");

    server = http.createServer((req, res) => {
      if (req.url === "/latest-v24.x/SHASUMS256.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(readFileSync(join(distDir, "SHASUMS256.txt")));
        return;
      }
      if (req.url === `/latest-v24.x/${tarballName}`) {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(readFileSync(tarballPath));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    const res = await runInstallerAsync(["--yes"], {
      env: {
        HOME: home,
        PATH: `${binDir}:${join(npmPrefix, "bin")}`,
        LLMTOP_NODE_DIR: nodeLocalDir,
        LLMTOP_NODE_DIST_URL: `http://127.0.0.1:${port}`,
        LLMTOP_NODE_MAJOR: "24",
        LLMTOP_UNAME_S: "Linux",
        LLMTOP_UNAME_M: "x86_64",
      },
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /Checksum verified/);
    assert.match(res.stdout, /llmtop 0\.1\.99/);
    assert.equal(existsSync(join(nodeLocalDir, "bin", "node")), true);
    assert.equal(existsSync(join(npmPrefix, "bin", "llmtop")), true);

    const bashrc = readFileSync(join(home, ".bashrc"), "utf8");
    assert.match(bashrc, new RegExp(nodeLocalDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing optional ssh/rsync explains multi-server sync and sudo, and continues when declined", () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-nosync-"));
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    const npmPrefix = join(tmp, "npm-global");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(npmPrefix, "bin"), { recursive: true });
    makeIsolatedSysBin(binDir);

    symlinkSync(process.execPath, join(binDir, "node"));
    writeExecutable(
      join(binDir, "npm"),
      `#!/usr/bin/env bash
if [ "\${1:-}" = "prefix" ] && [ "\${2:-}" = "-g" ]; then echo "${npmPrefix}"; exit 0; fi
if [ "\${1:-}" = "-v" ]; then echo "10.9.0"; exit 0; fi
if [ "\${1:-}" = "install" ]; then
  printf '#!/usr/bin/env bash\necho "0.1.99"\n' > "${npmPrefix}/bin/llmtop"
  chmod +x "${npmPrefix}/bin/llmtop"
  exit 0
fi
exit 0
`,
    );
    // Stub apt-get so Linux package manager detection prints the sudo command
    writeExecutable(join(binDir, "apt-get"), "#!/usr/bin/env bash\nexit 0\n");

    const res = runInstaller([], {
      input: "n\n",
      env: {
        HOME: home,
        PATH: `${binDir}:${join(npmPrefix, "bin")}`,
        LLMTOP_UNAME_S: "Linux",
        LLMTOP_UNAME_M: "x86_64",
      },
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /Missing optional tools: ssh rsync/);
    assert.match(res.stdout, /llmtop machine add/);
    assert.match(res.stdout, /requires sudo privileges/);
    assert.match(res.stdout, /Skipped optional ssh rsync\. Continuing/);
    assert.match(res.stdout, /llmtop 0\.1\.99/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("non-writable global npm prefix falls back to --prefix LLMTOP_NPM_PREFIX without sudo", () => {
  const tmp = mkdtempSync(join(tmpdir(), "llmtop-install-ro-prefix-"));
  const roPrefix = join(tmp, "ro-npm-global");
  try {
    const home = join(tmp, "home");
    const binDir = join(tmp, "bin");
    const userPrefix = join(tmp, "user-local");
    const npmLog = join(tmp, "npm.log");
    mkdirSync(home, { recursive: true });
    mkdirSync(roPrefix, { recursive: true });
    chmodSync(roPrefix, 0o555);
    makeIsolatedSysBin(binDir);

    symlinkSync(process.execPath, join(binDir, "node"));
    writeExecutable(join(binDir, "ssh"), "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(join(binDir, "rsync"), "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(
      join(binDir, "npm"),
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${npmLog}"
if [ "\${1:-}" = "prefix" ] && [ "\${2:-}" = "-g" ]; then
  echo "${roPrefix}"
  exit 0
fi
if [ "\${1:-}" = "-v" ]; then
  echo "10.9.0"
  exit 0
fi
if [ "\${1:-}" = "install" ]; then
  mkdir -p "${userPrefix}/bin"
  cat > "${userPrefix}/bin/llmtop" <<'EOS'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "0.1.99"; exit 0; fi
EOS
  chmod +x "${userPrefix}/bin/llmtop"
  exit 0
fi
exit 0
`,
    );

    const res = runInstaller(["--yes"], {
      env: {
        HOME: home,
        PATH: binDir,
        LLMTOP_NPM_PREFIX: userPrefix,
      },
    });

    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /not writable without sudo/);
    assert.match(readFileSync(npmLog, "utf8"), new RegExp(`install -g --prefix ${userPrefix} llmtop@latest`));
    assert.match(res.stdout, /llmtop 0\.1\.99/);
  } finally {
    chmodSync(roPrefix, 0o755);
    rmSync(tmp, { recursive: true, force: true });
  }
});
