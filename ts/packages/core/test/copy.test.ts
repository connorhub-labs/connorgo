import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundle, offer, open, receive, seal, take, unb64u } from "../src/copy";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "copy.json"), "utf8"));

test("the copy format matches the Python version byte for byte", async () => {
  assert.deepEqual(await open(fx.blob, unb64u(fx.key)), fx.bundle);
  const [, blob] = await seal(fx.bundle, unb64u(fx.key), unb64u(fx.iv));
  assert.equal(blob, fx.blob);
  await assert.rejects(open(fx.blob, new Uint8Array(32)), /doesn't match/);
});

function withFiles() {
  const f = fakePlatform([]);
  for (const [k, v] of Object.entries<string>(fx.bundle.files)) f.files.set(k, v);
  f.files.set("logins/BAD.cred", "ignored\nx\n");
  f.files.set("gamelogs/actions-202611.jsonl", "{}\n");
  return f;
}

test("a copy carries the logins, the OGS sign-in and settings, nothing else", async () => {
  const b = await bundle(new Hub(withFiles().platform));
  assert.deepEqual(b.files, fx.bundle.files);
});

test("one device offers, another receives once: logins saved and signed in again", async () => {
  const a = withFiles();
  const hubA = new Hub(a.platform);
  const off = await offer(hubA);
  assert.deepEqual(off.servers, ["kgs", "ogs"]);
  const code = `https://go.example.com/api/copy/${off.id}#k=${off.key}`;
  const b = fakePlatform([(r) => {
    const m = /\/api\/copy\/(.+)$/.exec(r.url);
    if (!m) return undefined;
    const blob = take(hubA, m[1]);
    return blob === null ? { status: 404, text: "gone" } : { text: blob };
  }]);
  const hubB = new Hub(b.platform);
  const relogged: string[] = [];
  for (const n of ["kgs", "ogs", "igs", "dgs"])
    hubB.adapters.set(n, { label: n, status: () => ({ connected: false }), relogin: async () => { relogged.push(n); } } as any);
  const r = await receive(hubB, code);
  assert.deepEqual(r.body, { ok: true, servers: ["kgs", "ogs"], ogs_oauth: true, settings: true });
  for (const [k, v] of Object.entries<string>(fx.bundle.files)) assert.equal(b.files.get(k), v);
  assert.deepEqual(relogged.sort(), ["kgs", "ogs"]);
  assert.ok(hubB.adapters.has("fox"), "the copied settings turned Fox on");
  await hubB.adapters.get("fox")!.stop();
  assert.equal(b.requests[0].url, `https://go.example.com/api/copy/${off.id}`);          // the key never goes out
  assert.match((await receive(hubB, code) as any).body.error, /used or has expired/);
  assert.match((await receive(hubB, "https://x/y") as any).body.error, /isn't a ConnorGo copy code/);
});
