/** Round 47 (ConnorGo became Gobana): the name on the page and in every language is Gobana; updates and links use
 *  github.com/connorhub-labs/gobana; what the report relay and other devices check keeps its old value. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { report, update } from "../src/index";
import * as copy from "../src/copy";

const staticDir = [4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "gobana", "static")).find((p) => existsSync(join(p, "index.html")))!;

test("the page says Gobana, never ConnorGo", () => {
  const p = readFileSync(join(staticDir, "index.html"), "utf8");
  assert.ok(p.includes("<title>Gobana</title>"));
  assert.equal(/connorgo/i.test(p), false);
  assert.ok(readFileSync(join(staticDir, "manifest.webmanifest"), "utf8").includes('"Gobana"'));
});

test("every language keeps the name Gobana untranslated (as many times as English has it)", () => {
  const en = JSON.parse(readFileSync(join(staticDir, "i18n", "en.json"), "utf8")) as string[];   // the pieces to translate
  const keys = en.filter((k) => k.includes("Gobana"));
  assert.ok(keys.length > 50);
  for (const f of readdirSync(join(staticDir, "i18n")).filter((f) => f !== "en.json")) {
    const t = JSON.parse(readFileSync(join(staticDir, "i18n", f), "utf8")) as Record<string, string>;
    assert.equal(/connorgo/i.test(JSON.stringify(t)), false, f);
    for (const k of keys) if (t[k]) assert.ok(t[k].includes("Gobana"), `${f}: ${k}`);
  }
});

test("updates come from connorhub-labs/gobana; the report relay keeps its address, marker and source", async () => {
  assert.equal(update.REPO, "connorhub-labs/gobana");
  assert.ok(update.RAW.startsWith("https://raw.githubusercontent.com/connorhub-labs/gobana/"));
  assert.equal(report.REPORT_URL, "https://connorgo-report.cmconnor.workers.dev/report");
  assert.equal(report.MARKER, "## ConnorGo diagnostics");
  assert.equal(JSON.parse(report.payload("t", "b", "1.0.0")).source, "connorgo");
});

test("Copy to another device: a code sealed the old way (ConnorGo) still opens", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const [, blob] = await copy.seal({ v: 1, files: {} }, key);
  assert.deepEqual(await copy.open(blob, key), { v: 1, files: {} });
  const iv = new Uint8Array(12);
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode("connorgo-copy-1") },
                                                        k, new TextEncoder().encode('{"v":1,"from":"old"}')));
  const old = new Uint8Array(12 + ct.length); old.set(iv); old.set(ct, 12);
  assert.deepEqual(await copy.open(copy.b64u(old), key), { v: 1, from: "old" });
});
