#!/usr/bin/env node
// Download the Node runtime that ships inside an installer, check it against nodejs.org's SHASUMS256.txt, and copy
// the node binary to <dest>.   Usage: node tools/get-node.js <win|darwin|linux> <x64|arm64> <dest file> [major]
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const [plat, arch, dest, major = "22"] = process.argv.slice(2);
if (!plat || !arch || !dest) { console.error("usage: get-node.js <win|darwin|linux> <x64|arm64> <dest> [major]"); process.exit(2); }
const base = `https://nodejs.org/dist/latest-v${major}.x/`;

(async () => {
  const sums = await (await fetch(base + "SHASUMS256.txt")).text();
  const ext = plat === "win" ? "zip" : "tar.gz";
  const re = new RegExp(`^([0-9a-f]{64})\\s+(node-v[\\d.]+-${plat}-${arch}\\.${ext.replace(".", "\\.")})$`, "m");
  const m = re.exec(sums);
  if (!m) throw new Error(`no ${plat}-${arch} build listed in ${base}`);
  const [, want, file] = m;
  const data = Buffer.from(await (await fetch(base + file)).arrayBuffer());
  const got = crypto.createHash("sha256").update(data).digest("hex");
  if (got !== want) throw new Error(`checksum mismatch for ${file}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-"));
  const archive = path.join(tmp, file);
  fs.writeFileSync(archive, data);
  execFileSync("tar", ["-xf", archive, "-C", tmp]);
  const dir = path.join(tmp, file.replace(/\.(zip|tar\.gz)$/, ""));
  const bin = plat === "win" ? path.join(dir, "node.exe") : path.join(dir, "bin", "node");
  fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
  fs.copyFileSync(bin, dest);
  fs.chmodSync(dest, 0o755);
  fs.copyFileSync(path.join(dir, "LICENSE"), path.join(path.dirname(path.resolve(dest)), "NODE-LICENSE"));
  console.log(`${file} (sha256 ok) -> ${dest}`);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
