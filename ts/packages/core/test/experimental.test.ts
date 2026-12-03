import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import * as api from "../src/api";
import { startCore, stopCore } from "../src/index";
import { fakePlatform } from "./fake";
import { CATALOG } from "../src/servers";
import { LOGIN_SERVERS } from "../src/store";

test("experimental servers stay off until turned on; on starts now, off disconnects now", async () => {
  const f = fakePlatform([]);
  const hub: Hub = await startCore(f.platform);
  assert.deepEqual([...hub.adapters.keys()].sort(), ["dgs", "igs", "kgs", "ogs"]);
  const r = await api.settings(hub, "POST", { experimental_set: { fox: true, nonsense: true } });
  assert.deepEqual(r.body.started, ["fox"]);
  assert.ok(hub.adapters.has("fox"));
  assert.deepEqual((await api.settings(hub, "GET")).body.experimental, ["fox"]);
  const off = await api.settings(hub, "POST", { experimental_set: { fox: false } });
  assert.deepEqual(off.body.stopped, ["fox"]);
  assert.ok(!hub.adapters.has("fox"));
  await stopCore(hub);

  const again = await startCore(f.platform);              // the saved setting decides what starts next time
  assert.ok(!again.adapters.has("fox"));
  await api.settings(again, "POST", { experimental: ["tygem", "playgo"] });
  await stopCore(again);
  const third = await startCore(f.platform);
  assert.deepEqual([...third.adapters.keys()].sort(), ["dgs", "igs", "kgs", "ogs", "playgo", "tygem"]);
  await stopCore(third);
});

test("each server is play, watch or hidden; hidden ones don't run, and the choice survives a restart", async () => {
  const f = fakePlatform([]);
  const hub: Hub = await startCore(f.platform);
  const cat = (hub.status() as any).catalog;
  assert.deepEqual(cat.map((c: any) => c.key), ["ogs", "kgs", "igs", "dgs", "playgo", "fox", "tygem", "playok", "littlegolem", "yike"]);
  assert.deepEqual(cat.find((c: any) => c.key === "playok"),
    { key: "playok", label: "PlayOK", kinds: ["live"], play: true, watch: true, guest: true, experimental: true, mode: "hidden", on: false });
  assert.deepEqual(cat.find((c: any) => c.key === "dgs"),
    { key: "dgs", label: "DGS", kinds: ["correspondence"], play: true, watch: true, guest: false, experimental: false, mode: "play", on: true });
  assert.equal(cat.find((c: any) => c.key === "fox").mode, "hidden");

  assert.equal((await api.settings(hub, "POST", { server_modes: { kgs: "sometimes" } })).status, 400);
  assert.equal((await api.settings(hub, "POST", { server_modes: { nope: "play" } })).status, 400);

  const r = await api.settings(hub, "POST", { server_modes: { igs: "hidden", ogs: "watch", kgs: "watch", tygem: "watch" } });
  assert.deepEqual(r.body.stopped, ["igs"]);
  assert.deepEqual(r.body.started, ["tygem"]);
  assert.ok(!hub.adapters.has("igs") && hub.adapters.has("kgs") && hub.adapters.has("tygem"));
  assert.equal(hub.modes.ogs, "watch");
  assert.equal(hub.modes.kgs, "watch");                   // signed out: KGS has no guests, so it just isn't signed in
  const st = await hub.store.settings();
  assert.deepEqual(st.experimental, ["tygem"]);           // older versions see the same choice
  await stopCore(hub);

  const again = await startCore(f.platform);
  assert.deepEqual([...again.adapters.keys()].sort(), ["dgs", "kgs", "ogs", "tygem"]);
  assert.deepEqual((await api.settings(again, "GET")).body.server_modes,
    { ogs: "watch", kgs: "watch", igs: "hidden", dgs: "play", playgo: "hidden", fox: "hidden", tygem: "watch",
      playok: "hidden", littlegolem: "hidden", yike: "hidden" });
  // a watch-only server can't be set to play: it watches
  await api.settings(again, "POST", { server_modes: { yike: "play" } });
  assert.equal(again.modes.yike, "watch");
  await (again.adapters.get("yike") as any)?.stop();
  await api.settings(again, "POST", { server_modes: { igs: "play" } });
  assert.ok(again.adapters.has("igs"));
  await stopCore(again);
});

test("watch is as a guest: the saved login isn't used until the server is set to Play", async () => {
  const f = fakePlatform([]);
  f.files.set("logins/igs.cred", "chris\nsecret\n");
  f.files.set("settings.json", JSON.stringify({ server_modes: { igs: "watch" } }));
  const hub: Hub = await startCore(f.platform);
  assert.equal(await hub.loginFor("igs"), null);
  assert.deepEqual(await hub.store.readCred("igs"), ["chris", "secret"]);   // still saved, just not used
  let relogged = 0;
  const igs = hub.adapters.get("igs")!;
  const orig = igs.relogin.bind(igs);
  igs.relogin = async () => { relogged++; return orig(); };
  const r = await api.settings(hub, "POST", { server_modes: { igs: "play" } });
  assert.deepEqual(r.body.switched, ["igs"]);
  assert.equal(relogged, 1);
  assert.deepEqual(await hub.loginFor("igs"), ["chris", "secret"]);
  // saving a login while only watching switches that server to Play
  await api.settings(hub, "POST", { server_modes: { ogs: "watch" } });
  const s = await api.login(hub, { server: "ogs", username: "chris", password: "pw" });
  assert.equal(s.body.mode, "play");
  assert.equal(hub.modes.ogs, "play");
  await stopCore(hub);
});

test("every server you can play on takes a saved login", () => {
  for (const [k, c] of Object.entries(CATALOG)) if (c.play) assert.ok((LOGIN_SERVERS as readonly string[]).includes(k), `${k} can't save a login`);
});

test("ranks on one scale across servers", async () => {
  const { strengthOf } = await import("../src/hub.js");
  assert.equal(strengthOf("7k"), -7);
  assert.equal(strengthOf("1d"), 0);
  assert.equal(strengthOf("5k*"), -5);
  assert.equal(strengthOf("9D"), 8);
  assert.equal(strengthOf("pro"), 10);
  assert.equal(strengthOf("2100"), 0);
  assert.equal(strengthOf("?"), null);
  assert.ok((strengthOf("2k") as number) > (strengthOf("7k") as number));
});

test("Active takes games on the chosen servers; elsewhere live invitations are declined, correspondence ones still show", async () => {
  const f = fakePlatform([]);
  const hub: Hub = await startCore(f.platform);
  assert.equal(hub.active, true);
  assert.ok(hub.available("ogs") && hub.available("igs"));     // by default: every server you're signed in to
  const declined: any[] = [];
  const ogs = hub.adapters.get("ogs")!;
  const realAct = ogs.act.bind(ogs);
  (ogs as any).act = async (op: string, m: any) => { if (op === "decline_invite") { declined.push(m.challenge_id); return null; } return realAct(op, m); };
  const sent: string[] = [];
  hub.clients.add({ send: (t: string) => { sent.push(t); }, close() {}, closed: false });

  assert.equal((await api.settings(hub, "POST", { accept: ["ogs", "nope"] })).status, 400);
  const r = await api.settings(hub, "POST", { accept: ["igs"] });
  assert.deepEqual(r.body.accept, ["igs"]);
  assert.ok(!hub.available("ogs") && hub.available("igs"));
  await hub.broadcast({ ev: "invite", server: "ogs", from: "bob", challenge_id: 7, speed: "live" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(declined, [7]);
  assert.ok(!sent.some((t) => t.includes('"invite"')), "a declined invitation isn't shown");
  assert.equal((hub.status() as any).declined[0].from, "bob");
  await hub.broadcast({ ev: "invite", server: "ogs", from: "carol", challenge_id: 8, speed: "correspondence" });
  assert.ok(sent.some((t) => t.includes('"carol"')), "correspondence invitations always show");

  await api.settings(hub, "POST", { active: false });           // the big switch: watching everywhere
  assert.ok(!hub.available("igs"));
  assert.equal((await api.settings(hub, "GET")).body.active, false);
  await stopCore(hub);
  const again = await startCore(f.platform);                   // survives a restart
  assert.equal(again.active, false);
  assert.deepEqual([...again.accept!], ["igs"]);
  await api.settings(again, "POST", { active: true, accept: null });
  assert.ok(again.available("ogs"));
  await stopCore(again);
});
