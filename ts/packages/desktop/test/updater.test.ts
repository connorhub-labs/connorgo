import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

test("an update downloads the release, checks it and swaps the app files", async () => {
  const work = mkdtempSync(join(tmpdir(), "cgup-"));
  process.env.CONNORGO_HOME = join(work, "home");
  const { fetchRelease, swapIn } = require("../src/updater") as typeof import("../src/updater");
  // a release archive with a new connorgo.js
  const src = join(work, "src");
  mkdirSync(join(src, "static"), { recursive: true });
  writeFileSync(join(src, "connorgo.js"), "// new");
  writeFileSync(join(src, ".connorgo-app"), "x");
  writeFileSync(join(src, "static", "index.html"), "new page");
  const tgz = join(work, "a.tar.gz");
  execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
  const data = readFileSync(tgz);
  const sum = createHash("sha256").update(data).digest("hex");
  let sums = `${sum}  connorgo-app.tar.gz\n`;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    const body = u.endsWith("/v9.9.9") ? JSON.stringify({ assets: [{ name: "connorgo-app.tar.gz", browser_download_url: "https://x/a" },
                                                                    { name: "SHA256SUMS", browser_download_url: "https://x/s" }] })
      : u === "https://x/a" ? data : u === "https://x/s" ? sums : null;
    return body === null ? new Response("no", { status: 404 }) : new Response(body);
  }) as typeof fetch;
  try {
    const neu = await fetchRelease("9.9.9");
    // the installed app: old files, plus the Node runtime that an update keeps
    const app = join(work, "app");
    mkdirSync(join(app, "static"), { recursive: true });
    writeFileSync(join(app, "connorgo.js"), "// old");
    writeFileSync(join(app, "static", "index.html"), "old page");
    writeFileSync(join(app, "node"), "runtime");
    swapIn(neu, app);
    assert.equal(readFileSync(join(app, "connorgo.js"), "utf8"), "// new");
    assert.equal(readFileSync(join(app, "static", "index.html"), "utf8"), "new page");
    assert.equal(readFileSync(join(app, "node"), "utf8"), "runtime");
    assert.ok(existsSync(join(app, ".old", "connorgo.js")));
    sums = `${"0".repeat(64)}  connorgo-app.tar.gz\n`;
    await assert.rejects(fetchRelease("9.9.9"), /checksum/);
    await assert.rejects(fetchRelease("1.0.0"), /HTTP 404/);
  } finally { globalThis.fetch = real; }
});
