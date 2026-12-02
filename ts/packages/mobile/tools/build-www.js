#!/usr/bin/env node
// Build the app's web folder (www/): the desktop's page, unchanged except for one script tag that loads the core
// (connorgo-app.js) first, plus the page's static files.
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const here = path.resolve(__dirname, "..");
const repo = path.resolve(here, "..", "..", "..");
const www = path.join(here, "www");
const version = /^version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(repo, "pyproject.toml"), "utf8"))[1];

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });
buildSync({
  entryPoints: [path.join(here, "src", "main.ts")], bundle: true, platform: "browser", target: ["es2022", "chrome100", "safari16"],
  alias: { "@connorgo/core": path.join(here, "..", "core", "src", "index.ts") },
  format: "iife", outfile: path.join(www, "connorgo-app.js"), define: { __CONNORGO_VERSION__: JSON.stringify(version) },
  legalComments: "eof", logLevel: "warning",
});
fs.cpSync(path.join(repo, "connorgo", "static"), path.join(www, "static"), { recursive: true });
const page = fs.readFileSync(path.join(repo, "connorgo", "static", "index.html"), "utf8");
const tag = '<script src="/connorgo-app.js"></script>';
const i = page.indexOf("<script");
if (i < 0) throw new Error("no <script> in index.html");
fs.writeFileSync(path.join(www, "index.html"), page.slice(0, i) + tag + "\n" + page.slice(i));
console.log(`built www/ for ConnorGo ${version}`);
