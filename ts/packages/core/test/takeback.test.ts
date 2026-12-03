import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Adapter } from "../src/hub";
import { fakeClient, fakePlatform } from "./fake";

/** A server that allows one sign-in, currently displaced by another device, with the given games on Home. */
function away(name: string, overview: any[]) {
  const a = {
    name, label: name.toUpperCase(), overview, elsewhere: true, taken: 0,
    status() { return a.elsewhere ? { elsewhere: true } : { connected: true, signed_in: true }; },
    async start() {}, async stop() {}, async relogin() {},
    async takeBack() { a.elsewhere = false; a.taken++; },
    async act() { return null; },
  };
  return a;
}

test("coming to the front takes back only servers with a live game here; the rest wait for Use it here", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const playing = away("kgs", [{ id: 1, phase: "play", speed: "fast", my_turn: false }]);
  const counting = away("igs", [{ id: 2, phase: "stone removal", speed: "live" }]);
  const idle = away("fox", []);
  const corr = away("playok", [{ id: 3, phase: "play", speed: "correspondence" }]);
  for (const a of [playing, counting, idle, corr]) hub.adapters.set(a.name, a as unknown as Adapter);
  const page = fakeClient();

  await hub.handle(page, { id: 1, op: "take_back", server: "all", live_only: true });
  assert.deepEqual(page.got.at(-1).data, { taken: ["kgs", "igs"] });
  assert.equal(idle.elsewhere, true, "no game here: the other device keeps Fox");
  assert.equal(corr.elsewhere, true, "a correspondence game isn't a reason to take it back");
  assert.ok(hub.inUse());

  // the person taps Use it here: that server comes back whatever is going on
  await hub.handle(page, { id: 2, op: "take_back", server: "fox" });
  assert.deepEqual(page.got.at(-1).data, { taken: ["fox"] });
  assert.equal(idle.elsewhere, false);
  assert.equal(corr.taken, 0);
});

test("the page's visible beat keeps this device in use past ten minutes", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  hub.foregroundAt = Date.now() - 11 * 60_000;           // came to the front 11 minutes ago and stayed there
  assert.equal(hub.inUse(), false);
  const page = fakeClient();
  await hub.handle(page, { id: 1, op: "visible" });
  assert.deepEqual(page.got.at(-1), { re: 1, ok: true, data: null });
  assert.equal(hub.inUse(), true);
});
