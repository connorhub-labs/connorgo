#!/usr/bin/env node
// For the install tests: serve a "newer release" locally, the way GitHub serves a real one, so an installed copy
// can be updated for real. Usage: node tools/fake-release.js <build dir with connorgo-app.tar.gz + SHA256SUMS> <version> [port]
// Then run the app with CONNORGO_UPDATE_RAW=http://127.0.0.1:<port>/raw CONNORGO_RELEASE_API=http://127.0.0.1:<port>/api/
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const [dir, version, port = "8199"] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const files = {
  "/raw/pyproject.toml": `[project]\nname = "connorgo"\nversion = "${version}"\n`,
  "/raw/CHANGELOG.md": `# Changelog\n\n## ${version}\n- The update test's release\n`,
  [`/api/v${version}`]: JSON.stringify({ tag_name: `v${version}`, assets: [
    { name: "connorgo-app.tar.gz", browser_download_url: `${base}/dl/connorgo-app.tar.gz` },
    { name: "SHA256SUMS", browser_download_url: `${base}/dl/SHA256SUMS` }] }),
};
http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (files[u] !== undefined) { res.end(files[u]); return; }
  if (u.startsWith("/dl/")) {
    const p = path.join(dir, path.basename(u));
    if (fs.existsSync(p)) { res.end(fs.readFileSync(p)); return; }
  }
  res.statusCode = 404; res.end("not found");
}).listen(Number(port), "127.0.0.1", () => console.log(`fake release ${version} on ${base}`));
