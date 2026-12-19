// Preloaded by `npm test` (node --import): every test process, and every CLI it spawns, gets a throwaway HOME, Claude
// config folder and llmtop config/data, so no test can read or write the real ones. LLMTOP_TEST makes the statusLine
// setup refuse a Claude folder outside the temp folder. npm_config_prefix keeps `npm -g` in the throwaway HOME: a test that
// runs the real `uninstall` must not remove the llmtop installed on this machine.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "llmtop-testhome-"));
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  LLMTOP_CONFIG: join(home, ".config", "llmtop", "config.json"),
  LLMTOP_DATA: join(home, ".config", "llmtop", "data"),
  LLMTOP_TEST: "1",
  npm_config_prefix: join(home, "npm-global"),
});
