// Runs every compiled test file (packages/*/dist/test/*.test.js) with node --test. Works on Node 20+ on any OS.
const { readdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const files = [];
for (const p of readdirSync(join(__dirname, "..", "packages"))) {
  const d = join(__dirname, "..", "packages", p, "dist", "test");
  if (existsSync(d)) for (const f of readdirSync(d)) if (f.endsWith(".test.js")) files.push(join(d, f));
}
const r = spawnSync(process.execPath, ["--test", "--test-timeout=60000", ...files], { stdio: "inherit" });
// every piece of on-screen English has a translation in each language (connorgo/static/i18n)
const t = spawnSync(process.execPath, [join(__dirname, "i18n-extract.js"), "--check"], { stdio: "inherit" });
if (t.status) console.log("translations: missing pieces (see above)");
process.exit((r.status ?? 1) || (t.status ?? 1));
