#!/usr/bin/env node
// Build the desktop app folder (the same files on every computer):
//   build/app/connorgo.js   the whole program in one file (core + desktop + ws + qrcode)
//   build/app/static/       the page
//   build/app/tray/         the tray / menu-bar icon scripts
//   build/app/VERSION, .connorgo-app (marks an installed copy, so it can update itself)
// and build/connorgo-app.tar.gz + SHA256SUMS (what self-update downloads). Installers add the Node runtime.
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");

const ts = path.resolve(__dirname, "..");
const repo = path.resolve(ts, "..");
const out = path.join(path.resolve(process.env.CONNORGO_BUILD_DIR || path.join(ts, "build")), "app");
const version = process.env.CONNORGO_VERSION || /^version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(repo, "pyproject.toml"), "utf8"))[1];

const buildDir = path.resolve(process.env.CONNORGO_BUILD_DIR || path.join(ts, "build"));
fs.rmSync(buildDir, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
buildSync({
  entryPoints: [path.join(ts, "packages", "desktop", "src", "cli.ts")],
  bundle: true, platform: "node", target: "node20", format: "cjs", outfile: path.join(out, "connorgo.js"),
  define: { __CONNORGO_VERSION__: JSON.stringify(version) },
  alias: { "@connorgo/core": path.join(ts, "packages", "core", "src", "index.ts") },   // from source: no tsc build needed
  external: ["bufferutil", "utf-8-validate"],           // optional speedups of ws; it works without them
  banner: { js: `// ConnorGo ${version} — https://github.com/connorhub-labs/connorgo (GPL-3.0-or-later)` },
  legalComments: "eof", logLevel: "warning",
});
fs.cpSync(path.join(repo, "connorgo", "static"), path.join(out, "static"), { recursive: true });
fs.cpSync(path.join(ts, "packages", "desktop", "tray"), path.join(out, "tray"), { recursive: true });
fs.writeFileSync(path.join(out, "VERSION"), version + "\n");
fs.writeFileSync(path.join(out, ".connorgo-app"), "ConnorGo app folder: self-update replaces the files here\n");
fs.copyFileSync(path.join(repo, "LICENSE"), path.join(out, "LICENSE"));

const tgz = path.join(buildDir, "connorgo-app.tar.gz");
execFileSync("tar", ["-czf", tgz, "-C", out, "."]);
const sum = crypto.createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
fs.writeFileSync(path.join(buildDir, "SHA256SUMS"), `${sum}  connorgo-app.tar.gz\n`);
console.log(`built ConnorGo ${version}: ${path.relative(ts, out)} and ${path.relative(ts, tgz)} (${(fs.statSync(tgz).size / 1024).toFixed(0)} KB)`);
