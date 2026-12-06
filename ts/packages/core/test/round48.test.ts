/** Round 48: the offline copy (from the phone app, or between two apps on one phone, no computer): a code plus a
 *  passphrase (PBKDF2-SHA256 600,000 rounds, AES-GCM, "connorgo-copy-2"), refused after 15 minutes; the online copy
 *  works as before; a code made by ConnorGo's bridge build opens in ConnorGo. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import * as copy from "../src/copy";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const files = {
  "logins/kgs.cred": "chris\nkgs-secret\n",
  "logins/ogs.oauth.json": '{"access_token":"a","refresh_token":"r"}',
  "settings.json": '{"lang":"en"}',
};
const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

// copied settings start the servers they don't hide: stop them when done, so the test run ends
const hubs: Hub[] = [];
after(async () => { for (const h of hubs) for (const a of h.adapters.values()) { try { await (a as any).stop?.(); } catch { /* fine */ } } });

function phone(withFiles = true) {
  const f = fakePlatform([]);
  if (withFiles) for (const [k, v] of Object.entries(files)) f.files.set(k, v);
  const hub = new Hub(f.platform);
  hubs.push(hub);
  const relogged: string[] = [];
  for (const n of ["kgs", "ogs"]) hub.adapters.set(n, { label: n, status: () => ({ connected: false }), relogin: async () => { relogged.push(n); } } as any);
  return { f, hub, relogged };
}

test("the passphrase: 12 characters without 0/O/1/I/L; typed in lower case, with spaces or dashes, it still opens", async () => {
  for (let i = 0; i < 50; i++) assert.match(copy.newPassphrase(), /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{12}$/);
  assert.ok(copy.KDF_ROUNDS >= 600_000);
  const [code, pass] = await copy.sealOffline({ v: 1, files: {} });
  const typed = pass.toLowerCase().match(/.{1,4}/g)!.join(" - ");
  assert.equal((await copy.openOffline(code, typed)).v, 1);
});

test("offline copy round trip: one app makes the code, the other receives it with the passphrase — same as a copy from a computer", async () => {
  const a = phone();
  const made = await copy.offlineCode(a.hub);
  assert.match(made.code, /^copy2:[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
  assert.deepEqual([made.servers, made.ogs_oauth, made.settings, made.expires_in], [["kgs"], true, true, 900]);
  assert.ok(copy.isOffline(made.code) && copy.isOffline(` ${made.code}\n`));
  assert.ok(!made.code.includes(made.passphrase), "the passphrase isn't in the code");
  const b = phone(false);
  b.f.files.set("logins/kgs.cred", "old\nold\n");
  const need = await copy.receive(b.hub, made.code);
  assert.deepEqual([need.body.ok, (need.body as any).need_passphrase], [false, true]);
  const r = await copy.receive(b.hub, made.code, made.passphrase);
  assert.deepEqual(r.body, { ok: true, servers: ["kgs"], ogs_oauth: true, settings: true });
  for (const [k, v] of Object.entries(files)) assert.equal(b.f.files.get(k), v, k);
  assert.deepEqual(b.relogged.sort(), ["kgs", "ogs"]);
  assert.equal(b.f.requests.length, 0, "nothing goes over the network");
});

test("a wrong passphrase is said plainly and nothing is saved", async () => {
  const [code] = await copy.sealOffline({ v: 1, files }, "ABCDEFGHJKMN");
  const b = phone(false);
  const r = await copy.receive(b.hub, code, "ABCDEFGHJKMP");
  assert.deepEqual(r.body, { ok: false, error: "That passphrase doesn't match" });
  assert.equal(b.f.files.size, 0);
});

test("a code older than 15 minutes is refused", async () => {
  const [code, pass] = await copy.sealOffline({ v: 1, files }, undefined, Date.now() - 16 * 60_000);
  const r = await copy.receive(phone(false).hub, code, pass);
  assert.deepEqual(r.body, { ok: false, error: "That copy code is older than 15 minutes: make a new one" });
  const [fresh, p2] = await copy.sealOffline({ v: 1, files }, undefined, Date.now() - 14 * 60_000);
  assert.equal((await copy.receive(phone(false).hub, fresh, p2)).body.ok, true);
});

test("a changed or cut-off code doesn't open", async () => {
  const [code, pass] = await copy.sealOffline({ v: 1, files });
  const i = code.length - 20;
  const flipped = code.slice(0, i) + (code[i] === "A" ? "B" : "A") + code.slice(i + 1);
  assert.match((await copy.receive(phone(false).hub, flipped, pass)).body.error as string, /That passphrase doesn't match/);
  const salt = code.replace(/^copy2:(.)/, (_, c) => "copy2:" + (c === "A" ? "B" : "A"));
  assert.match((await copy.receive(phone(false).hub, salt, pass)).body.error as string, /That passphrase doesn't match/);
  assert.match((await copy.receive(phone(false).hub, code.slice(0, 40), pass)).body.error as string, /isn't a ConnorGo copy code|damaged/);
  await assert.rejects(copy.openOffline(code.slice(0, code.length - 30), pass), /passphrase doesn't match|damaged/);
});

test("the online copy (a computer's QR code) still works and isn't taken for an offline code", async () => {
  const a = phone();
  const off = await copy.offer(a.hub);
  const code = `https://go.example.com/api/copy/${off.id}#k=${off.key}`;
  assert.equal(copy.isOffline(code), false);
  const b = fakePlatform([(r) => { const m = /\/api\/copy\/(.+)$/.exec(r.url); return m ? { text: copy.take(a.hub, m[1]) ?? "" } : undefined; }]);
  const hubB = new Hub(b.platform);
  hubs.push(hubB);
  for (const n of ["kgs", "ogs"]) hubB.adapters.set(n, { label: n, status: () => ({ connected: false }), relogin: async () => {} } as any);
  assert.deepEqual((await copy.receive(hubB, code, "ignored")).body, { ok: true, servers: ["kgs"], ogs_oauth: true, settings: true });
});

test("the page: the app makes an offline code, the passphrase is shown but never copied, receive asks for it", () => {
  const p = page();
  assert.ok(p.includes('<button class="b pri" id="cpstart">${app?"Make copy code":"Show copy code"}</button>'));
  assert.ok(p.includes('fetch("/api/copy/offline"'));
  assert.ok(p.includes("copyText(r.code,"), "the code goes to the clipboard");
  assert.equal(/writeText\([^)]*pass/.test(p) || /copyText\([^)]*pass/.test(p), false, "the passphrase never does");
  assert.ok(p.includes('id="cppass"') && p.includes("JSON.stringify(off?{code,passphrase:pass}:{code})"));
  assert.ok(p.includes('btnSay(rv,"Received ✓","Receive")') && p.includes('btnSay(rv,"Not copied — try again","Receive",6000)'));
  assert.ok(p.includes('btnSay(st,"Code ready ✓","Make a new code")'));
});

// made by ConnorGo's bridge build (branch connorgo-bridge, the old app com.connorgo.app) with fixed inputs; the same
// test is on both branches, so a code from either app opens in the other
const BRIDGE = { code: "copy2:AQIDBAUGBwgJCgsMDQ4PEA.yMnKy8zNzs_Q0dLTTLnVbyd-WeaK8-99mg6sw_8aQF1fgZc4qMfGJ-lg2PBbs-x3HQfagkx91xosq6mRTOpvDvqCn-AYeGzbP3Q8K2hvjrJAbUrHn1eOYUcVIo0Q4Fnh0HBVPkxRhxyWQMczo2BI5PIwLHJLEZjQM97hfEqx8Vp7Q44dJBBckKooAl7mDehHw5thmHxTH6bDtc_i7pSYJgY4mWP3qq1o0rrnchU",
                 pass: "BRDG2345HJKM", at: 1796558400000 };
test("a code made by the old app's bridge build (ConnorGo) opens in Gobana, and the other way round", async () => {
  const d = await copy.openOffline(BRIDGE.code, BRIDGE.pass, BRIDGE.at + 60_000);
  assert.deepEqual(d.files, { "logins/kgs.cred": "tester\nnot-a-real-password\n", "settings.json": '{"lang":"en"}' });
  assert.equal(d.at, BRIDGE.at);
  await assert.rejects(copy.openOffline(BRIDGE.code, BRIDGE.pass, BRIDGE.at + 16 * 60_000), /older than 15 minutes/);
  const salt = new Uint8Array(16).map((_, i) => i + 1), iv = new Uint8Array(12).map((_, i) => 200 + i);
  const [again] = await copy.sealOffline({ v: 1, from: "capacitor", version: "1.0.0", files: d.files }, BRIDGE.pass, BRIDGE.at, salt, iv);
  assert.equal(again.slice(0, 40), BRIDGE.code.slice(0, 40), "same salt and iv, same format");
  assert.deepEqual((await copy.openOffline(again, BRIDGE.pass, BRIDGE.at)).files, d.files);
});
