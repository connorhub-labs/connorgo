import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import * as api from "../src/api";
import { startCore, stopCore } from "../src/index";
import { fakePlatform } from "./fake";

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
  assert.deepEqual(cat.map((c: any) => c.key), ["ogs", "kgs", "igs", "dgs", "playgo", "fox", "tygem", "playok", "yike"]);
  assert.deepEqual(cat.find((c: any) => c.key === "playok"),
    { key: "playok", label: "PlayOK", kinds: ["live"], play: false, watch: true, experimental: true, mode: "hidden", on: false });
  assert.deepEqual(cat.find((c: any) => c.key === "dgs"),
    { key: "dgs", label: "DGS", kinds: ["correspondence"], play: true, watch: true, experimental: false, mode: "play", on: true });
  assert.equal(cat.find((c: any) => c.key === "fox").mode, "hidden");

  assert.equal((await api.settings(hub, "POST", { server_modes: { kgs: "sometimes" } })).status, 400);
  assert.equal((await api.settings(hub, "POST", { server_modes: { nope: "play" } })).status, 400);

  const r = await api.settings(hub, "POST", { server_modes: { igs: "hidden", kgs: "watch", tygem: "watch" } });
  assert.deepEqual(r.body.stopped, ["igs"]);
  assert.deepEqual(r.body.started, ["tygem"]);
  assert.ok(!hub.adapters.has("igs") && hub.adapters.has("kgs") && hub.adapters.has("tygem"));
  assert.equal(hub.modes.kgs, "watch");
  const st = await hub.store.settings();
  assert.deepEqual(st.experimental, ["tygem"]);           // older versions see the same choice
  await stopCore(hub);

  const again = await startCore(f.platform);
  assert.deepEqual([...again.adapters.keys()].sort(), ["dgs", "kgs", "ogs", "tygem"]);
  assert.deepEqual((await api.settings(again, "GET")).body.server_modes,
    { ogs: "play", kgs: "watch", igs: "hidden", dgs: "play", playgo: "hidden", fox: "hidden", tygem: "watch",
      playok: "hidden", yike: "hidden" });
  // a watch-only server can't be set to play: it watches
  await api.settings(again, "POST", { server_modes: { yike: "play" } });
  assert.equal(again.modes.yike, "watch");
  await (again.adapters.get("yike") as any)?.stop();
  await api.settings(again, "POST", { server_modes: { igs: "play" } });
  assert.ok(again.adapters.has("igs"));
  await stopCore(again);
});
